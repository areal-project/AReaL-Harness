//! Count dense schedules in constant-offset civil-day segments. Each segment
//! intersects the UTC cadence with the window, including on transition days.
use super::*;

struct Window {
    zone: Tz,
    start: i64,
    end: i64,
    weekdays: Vec<u8>,
}

impl Window {
    fn parse(w: &ActiveWindow) -> Result<Self> {
        let weekdays = w.weekdays.clone().unwrap_or_else(|| (1..=7).collect());
        if weekdays.is_empty()
            || weekdays
                .iter()
                .enumerate()
                .any(|(i, n)| !(1..=7).contains(n) || weekdays[..i].contains(n))
        {
            return Err(invalid("expected distinct ISO weekdays 1..7"));
        }
        Ok(Self {
            zone: zone(&w.time_zone)?,
            start: time(&w.start_local_time)?
                .num_seconds_from_midnight()
                .into(),
            end: time(&w.end_local_time)?.num_seconds_from_midnight().into(),
            weekdays,
        })
    }
    // Return current membership and the next civil boundary. For overnight
    // hours before end, the weekday always belongs to yesterday.
    fn bounds(&self, day: NaiveDate, s: i64) -> (bool, i64) {
        let overnight = self.end <= self.start;
        let previous = overnight && s < self.end;
        let owner = if previous {
            day.pred_opt().unwrap()
        } else {
            day
        };
        let open = previous || (s >= self.start && (overnight || s < self.end));
        let allowed = self
            .weekdays
            .contains(&(owner.weekday().number_from_monday() as u8));
        let boundary = if open {
            self.end + if overnight && !previous { 86400 } else { 0 }
        } else if s < self.start {
            self.start
        } else {
            86400
        };
        (allowed && open, boundary)
    }
    fn close(&self, at: i64) -> Result<i64> {
        let t = self.zone.timestamp_opt(at, 0).unwrap();
        let (inside, end) = self.bounds(t.date_naive(), t.num_seconds_from_midnight().into());
        if !inside {
            return Err(invalid("slot outside active window"));
        }
        let mut local =
            t.date_naive().and_hms_opt(0, 0, 0).unwrap() + chrono::Duration::seconds(end);
        // If the close is in a gap, close at the transition.
        for _ in 0..=1440 {
            if let Some(t) = self.zone.from_local_datetime(&local).earliest() {
                return Ok(t.timestamp());
            }
            local += chrono::Duration::minutes(1);
        }
        Err(invalid("unresolvable window end"))
    }
}

struct Cron {
    zone: Tz,
    seconds: Vec<i64>,
    days: u64,
    months: u64,
    weekdays: u64,
    both_restricted: bool,
}

fn field(text: &str, min: u32, max: u32, names: &[&str]) -> Result<u64> {
    let bad = || invalid("invalid cron field");
    let number = |v: &str| -> Result<u32> {
        let n = if let Some(i) = names.iter().position(|name| v.eq_ignore_ascii_case(name)) {
            i as u32 + min
        } else if v.bytes().all(|b| b.is_ascii_digit()) {
            v.parse().map_err(|_| bad())?
        } else {
            return Err(bad());
        };
        if !(min..=max).contains(&n) {
            return Err(bad());
        }
        Ok(n)
    };
    let mut mask = 0;
    for item in text.split(',') {
        let (range, step) = if let Some((r, n)) = item.split_once('/') {
            let step = n.parse::<u32>().map_err(|_| bad())?;
            if step == 0 {
                return Err(bad());
            }
            (r, step)
        } else {
            (item, 1)
        };
        let (a, b) = if range == "*" {
            (min, max)
        } else if let Some((a, b)) = range.split_once('-') {
            (number(a)?, number(b)?)
        } else {
            let n = number(range)?;
            (n, if item.contains('/') { max } else { n })
        };
        if b < a {
            return Err(bad());
        }
        for n in (a..=b).step_by(step as usize) {
            mask |= 1u64 << n
        }
    }
    Ok(mask)
}

impl Cron {
    fn parse(expr: &str, tz: &str) -> Result<Self> {
        let mut fields = expr.split_ascii_whitespace();
        let [m, h, d, mon, w] = std::array::from_fn(|_| fields.next().unwrap_or(""));
        if fields.next().is_some() || w.is_empty() {
            return Err(invalid("cron requires five fields"));
        }
        let minutes = field(m, 0, 59, &[])?;
        let hours = field(h, 0, 23, &[])?;
        let seconds = (0..1440i64)
            .filter(|v| hours & (1 << (v / 60)) != 0 && minutes & (1 << (v % 60)) != 0)
            .map(|v| v * 60)
            .collect();
        let weekdays = field(w, 0, 7, &["sun", "mon", "tue", "wed", "thu", "fri", "sat"])?;
        Ok(Self {
            zone: zone(tz)?,
            seconds,
            days: field(d, 1, 31, &[])?,
            months: field(
                mon,
                1,
                12,
                &[
                    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov",
                    "dec",
                ],
            )?,
            weekdays: weekdays | (weekdays >> 7),
            both_restricted: !d.starts_with('*') && !w.starts_with('*'),
        })
    }
    fn matches(&self, day: NaiveDate) -> bool {
        let dom = self.days & (1 << day.day()) != 0;
        let dow = self.weekdays & (1 << day.weekday().num_days_from_sunday()) != 0;
        self.months & (1 << day.month()) != 0
            && if self.both_restricted {
                dom || dow
            } else {
                dom && dow
            }
    }
}

// Split at each change of local offset or end of a repeated hour.
// This makes seconds since civil midnight linear on [at, limit).
fn civil_segment(tz: Tz, at: i64, limit: &mut i64) -> (NaiveDate, i64, bool) {
    let start = tz.timestamp_opt(at, 0).unwrap();
    let s = i64::from(start.num_seconds_from_midnight());
    *limit = (*limit).min(at + 86400 - s);
    let earlier = |t: i64| {
        let local = tz.timestamp_opt(t, 0).unwrap().naive_local();
        tz.from_local_datetime(&local)
            .earliest()
            .unwrap()
            .timestamp()
            == t
    };
    let first = earlier(at);
    let same =
        |t| tz.timestamp_opt(t, 0).unwrap().offset() == start.offset() && (first || !earlier(t));
    if !same(*limit - 1) {
        let (mut lo, mut hi) = (at, *limit - 1);
        while hi - lo > 1 {
            let mid = (hi + lo) / 2;
            if same(mid) { lo = mid } else { hi = mid }
        }
        *limit = hi;
    }
    (start.date_naive(), s, first)
}

enum Cadence {
    Interval(i64, i64),
    Cron(Cron),
}
pub(super) struct Timed {
    cadence: Cadence,
    window: Option<Window>,
}
impl Timed {
    pub(super) fn interval(anchor: i64, secs: u64, w: &ActiveWindow) -> Result<Self> {
        Ok(Self {
            cadence: Cadence::Interval(anchor, secs as i64),
            window: Some(Window::parse(w)?),
        })
    }
    pub(super) fn cron(expr: &str, tz: &str, w: Option<&ActiveWindow>) -> Result<Self> {
        Ok(Self {
            cadence: Cadence::Cron(Cron::parse(expr, tz)?),
            window: w.map(Window::parse).transpose()?,
        })
    }
    pub(super) fn anchor(&self, now: i64) -> i64 {
        match self.cadence {
            Cadence::Interval(anchor, _) => anchor,
            Cadence::Cron(_) => now,
        }
    }
    pub(super) fn close(&self, at: i64) -> Result<Option<i64>> {
        self.window.as_ref().map(|w| w.close(at)).transpose()
    }
    // Return the first, last and number of occurrences in this segment.
    fn segment(&self, at: i64, end: &mut i64) -> Option<(i64, i64, u64)> {
        if let Some(w) = &self.window {
            let (day, s, first) = civil_segment(w.zone, at, end);
            let (open, boundary) = w.bounds(day, s);
            *end = (*end).min(at + boundary - s);
            if !open || !first {
                return None;
            }
        }
        match &self.cadence {
            Cadence::Interval(anchor, step) => {
                let first = at + (anchor - at).rem_euclid(*step);
                if first >= *end {
                    return None;
                }
                let n = (*end - first - 1) / step;
                Some((first, first + n * step, n as u64 + 1))
            }
            Cadence::Cron(c) => {
                let (day, s, first) = civil_segment(c.zone, at, end);
                if !first || !c.matches(day) {
                    return None;
                }
                let base = at - s;
                let a = c.seconds.partition_point(|v| *v < s);
                let b = c.seconds.partition_point(|v| base + v < *end);
                (a < b).then(|| (base + c.seconds[a], base + c.seconds[b - 1], (b - a) as u64))
            }
        }
    }
    pub(super) fn next(&self, from: i64) -> Option<i64> {
        let mut at = from.max(0).max(self.anchor(0));
        let horizon = MAX_AT.min(at.saturating_add(SEARCH_LIMIT as i64 * 86400));
        while at <= horizon {
            if let Cadence::Interval(anchor, step) = self.cadence {
                at += (anchor - at).rem_euclid(step);
                if at > horizon {
                    break;
                }
            }
            let mut end = horizon + 1;
            if let Some((first, ..)) = self.segment(at, &mut end) {
                return Some(first);
            }
            at = end;
        }
        None
    }
    pub(super) fn due(&self, first: i64, now: i64) -> DueRange {
        let mut at = first;
        let mut count = 0;
        let mut last = first;
        // Bound a single offline transaction even for centuries of downtime.
        let through = now.min(first + 3660 * 86400).min(MAX_AT);
        while at <= through {
            let mut end = through + 1;
            if let Some((_, slot, n)) = self.segment(at, &mut end) {
                last = slot;
                count += n;
            }
            at = end;
        }
        DueRange {
            first,
            last,
            count,
            next: self.next(through + 1),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn window(zone: &str, start: &str, end: &str, days: Option<Vec<u8>>) -> ActiveWindow {
        ActiveWindow {
            time_zone: zone.into(),
            start_local_time: start.into(),
            end_local_time: end.into(),
            weekdays: days,
        }
    }
    #[test]
    fn cron_and_interval_share_opening_day_and_half_open_close() -> Result<()> {
        let w = window("UTC", "23:00", "01:00", Some(vec![4]));
        let t = Timed::interval(17, 60, &w)?;
        assert_eq!(t.next(0), Some(23 * 3600 + 17));
        assert_eq!(t.close(86417)?, Some(90000));
        assert_eq!(t.next(90000), Some(7 * 86400 + 23 * 3600 + 17));
        let c = Timed::cron("*/15 0,23 * JAN thu-fri", "UTC", Some(&w))?;
        assert_eq!(c.due(23 * 3600, 90000).count, 8);
        assert!(Timed::cron("* * * * * *", "UTC", None).is_err());
        assert!(Timed::cron("60 * * * *", "UTC", None).is_err());
        Ok(())
    }
    #[test]
    fn fold_uses_first_and_offline_counts_segments() -> Result<()> {
        let w = window("America/New_York", "01:00", "02:00", None);
        let t = Timed::interval(0, 1, &w)?;
        let start = iso("2026-11-01T05:00:00Z")?;
        assert_eq!(t.due(start, start + 7199).count, 3600);
        assert_eq!(t.next(start + 3600), Some(start + 90000));
        assert_eq!(t.close(start)?, Some(start + 7200));
        let c = Timed::cron("30 1 * * *", "America/New_York", None)?;
        assert_eq!(c.next(start + 1801), Some(start + 91800));
        let dense = Timed::interval(0, 1, &window("UTC", "00:00", "12:00", None))?;
        let range = dense.due(0, 3650 * 86400 - 1);
        assert_eq!(
            (range.count, range.next),
            (3650 * 43200, Some(3650 * 86400))
        );
        Ok(())
    }
}
