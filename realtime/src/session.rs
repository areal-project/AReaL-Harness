use crate::{
    Receiver, Result,
    wire::{self, Command, Mode, Socket, Start},
};
use serde_json::{Value, json};
use std::{collections::VecDeque, time::Duration};
use tokio::time::{Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::Message;

pub(crate) async fn transmit(socket: &mut Socket, value: Value) -> Result<()> {
    wire::send(socket, Message::Text(value.to_string().into())).await
}

pub(crate) fn parse(input: Option<Result<Vec<u8>>>) -> Result<Command> {
    match input {
        Some(line) => serde_json::from_slice(&line?).map_err(|_| "BAD_COMMAND"),
        None => Err("INPUT_CLOSED"),
    }
}

pub(crate) async fn handshake(
    socket: &mut Socket,
    created: impl FnOnce(&Value) -> Result<Value>,
) -> Result<Value> {
    timeout(Duration::from_secs(5), async {
        let input = wire::as_event(wire::receive(socket).await?)?;
        transmit(socket, created(&input)?).await?;
        wire::as_event(wire::receive(socket).await?)
    })
    .await
    .map_err(|_| "HANDSHAKE_TIMEOUT")?
}

pub async fn serve(start: Start, local: bool, rx: &mut Receiver) -> Result<()> {
    if start.version != 1 {
        return Err("BAD_VERSION");
    }
    let ms = start.receipt_timeout_ms.unwrap_or(1280);
    if !(80..=8000).contains(&ms) {
        return Err("BAD_TIMEOUT");
    }
    match start.mode {
        Mode::Turn => crate::turn_transport::serve(start, local, rx).await,
        Mode::Live if start.managed.is_some() => Err("BAD_LIVE_SETTINGS"),
        Mode::Live
            if start
                .settings
                .as_ref()
                .is_some_and(|s| s["profile"] == crate::live_session::PROFILE) =>
        {
            crate::live_session::serve(start, local, rx).await
        }
        Mode::Live => live(start, local, rx).await,
    }
}

async fn live(start: Start, local: bool, rx: &mut Receiver) -> Result<()> {
    use areal_realtime::live::{LiveSession, PROFILE};
    if start.max_inflight.is_some() || start.onset_profile.is_some() {
        return Err("BAD_LIVE_SETTINGS");
    }
    let mut codec = LiveSession::new(start.settings.clone().ok_or("MISSING_PROFILE")?)?;
    let mut socket = timeout(Duration::from_secs(5), wire::open(&start, local))
        .await
        .map_err(|_| "CONNECT_TIMEOUT")??;
    let ack = handshake(&mut socket, |event| codec.created(event)).await?;
    codec.updated(&ack)?;
    wire::emit(
        &json!({"type":"ready","version":1,"mode":"live","profile":PROFILE,
        "input_rate":codec.input_rate(),"output_rate":codec.output_rate(),
        "max_inflight":codec.max_inflight(),"supports_cancel":codec.supports_cancel(),
        "cancel_scope":"server_current","supports_targeted_cancel":false,
        "supports_truncate":codec.supports_truncate(),"truncate_ack":false}),
    )
    .await?;
    let receipt_timeout = Duration::from_millis(start.receipt_timeout_ms.unwrap_or(5000));
    let mut receipts = VecDeque::new();
    let mut closing = None;
    let mut cancel = None;
    loop {
        let deadline = [receipts.front().copied(), closing, cancel]
            .into_iter()
            .flatten()
            .min();
        tokio::select! {
            _=sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some()=>return Err("LIVE_TIMEOUT"),
            command=rx.recv()=>{
                // 即使窗口已满仍读取控制指令。超窗输入直接失败，禁止静默丢弃或重放。
                let request=match parse(command)? {
                    Command::Append{seq,audio,playing:None}=>{
                        let packet=codec.append(seq,&wire::decode(&audio)?)?;
                        receipts.push_back(Instant::now()+receipt_timeout);
                        packet
                    }
                    Command::End=>{
                        closing=Some(Instant::now()+Duration::from_secs(15));
                        codec.end()?
                    }
                    Command::Cancel{response_id,scope:wire::CancelScope::Current}=>{
                        cancel=Some(Instant::now()+receipt_timeout);
                        codec.cancel(&response_id)?
                    }
                    Command::Truncate{item_id,audio_end_ms}=>{
                        codec.truncate(&item_id,audio_end_ms)?
                    }
                    Command::Close=>{
                        closing=Some(Instant::now()+receipt_timeout);
                        codec.close()?
                    }
                    _=>return Err("BAD_COMMAND")
                };
                transmit(&mut socket,request).await?;
            }
            message=wire::receive(&mut socket)=>{
                let Some(event)=codec.receipt(wire::as_event(message?)?)? else {continue};
                match event["type"].as_str() {
                    Some("sglang.input_audio.accepted")=>{ receipts.pop_front().ok_or("BAD_LIVE_RECEIPT")?; }
                    Some("response.done")=>cancel=None,
                    Some("session.closed")=>{
                        if !receipts.is_empty() || cancel.is_some(){return Err("LIVE_INCOMPLETE");}
                        wire::emit(&event).await?;
                        let _=wire::send(&mut socket,Message::Close(None)).await;
                        return Ok(());
                    }
                    _=>{}
                }
                wire::emit(&event).await?;
            }
        }
    }
}
