// 源码只通过消息传递。两个文档均拒绝外部资源，仅执行带本次 nonce 的脚本。
function documentHtml(script: string, body = "") {
  const nonce = crypto.randomUUID();
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>body{margin:0;overflow:hidden;font-family:system-ui}img{width:100vw;height:100vh;object-fit:contain;user-select:none;touch-action:none;cursor:grab}img:active{cursor:grabbing}</style>
<body>${body}<script nonce="${nonce}">${script}</script>`;
}

export function rendererHtml(gzip: string) {
  if (!/^[A-Za-z0-9+/=]*$/.test(gzip)) throw new Error("Invalid Mermaid bundle encoding");
  return documentHtml(String.raw`
const nonce = document.currentScript.nonce;
const post = value => window.nsh.postMessage(value);
async function boot() {
  const bytes = Uint8Array.from(atob("${gzip}"), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  const script = document.createElement("script");
  script.nonce = nonce;
  script.textContent = await new Response(stream).text();
  document.head.append(script);
  script.remove();
  if (!window.mermaid) throw Error();
  window.addEventListener("message", async event => {
    const { id, source, theme, scale } = JSON.parse(event.data);
    try {
      mermaid.initialize({ startOnLoad:false, securityLevel:"strict", suppressErrorRendering:true,
        theme:theme === "dark" ? "dark" : "default", htmlLabels:false, maxEdges:500,
        secure:[...mermaid.mermaidAPI.defaultConfig.secure, "theme", "themeCSS", "htmlLabels", "startOnLoad"] });
      const result = await mermaid.render("diagram" + id, source);
      const svg = new DOMParser().parseFromString(result.svg, "image/svg+xml").documentElement;
      const { width, height } = svg.viewBox.baseVal;
      if (!(width > 0 && height > 0)) throw Error();
      const ratio = Math.min(scale, 2048 / width, 2048 / height, Math.sqrt(2000000 / (width * height)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(width * ratio));
      canvas.height = Math.max(1, Math.floor(height * ratio));
      svg.setAttribute("width", canvas.width);
      svg.setAttribute("height", canvas.height);
      svg.style.maxWidth = "none";
      const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type:"image/svg+xml" });
      if (blob.size > 750000) throw Error();
      const vector = await new Promise((resolve,reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
      const image = new Image();
      image.src = vector;
      await image.decode();
      canvas.getContext("2d").drawImage(image, 0, 0);
      const png = canvas.toDataURL("image/png");
      if (png.length > 1000000) throw Error();
      post(JSON.stringify({ id, png, vector }));
    } catch { post(JSON.stringify({ id, error:true })); }
    finally { document.body.replaceChildren(); }
  });
  post("ready");
}
boot().catch(() => post("failed"));`);
}

// 放大时仅将 SVG 作为图片查看，避免在文档中插入图表的标记或链接。
export function modalHtml(vector: string, background: string) {
  const safeBackground = JSON.stringify(background)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return documentHtml(String.raw`
document.body.style.background = ${safeBackground};
const image = document.querySelector("img");
let x = 0, y = 0, zoom = 1;
function draw() { image.style.transform = "translate(" + x + "px," + y + "px) scale(" + zoom + ")"; }
function reset() { x = y = 0; zoom = 1; draw(); }
function scale(factor, dx = 0, dy = 0) {
  const next = Math.min(12, Math.max(0.25, zoom * factor));
  x = dx + (x - dx) * next / zoom;
  y = dy + (y - dy) * next / zoom;
  zoom = next;
  draw();
}
image.onpointerdown = e => image.setPointerCapture(e.pointerId);
image.onpointermove = e => {
  if (image.hasPointerCapture(e.pointerId)) { x += e.movementX; y += e.movementY; draw(); }
};
image.onwheel = e => {
  e.preventDefault();
  scale(Math.exp(-e.deltaY * 0.002), e.clientX - innerWidth/2, e.clientY - innerHeight/2);
};
image.ondblclick = reset;
window.onkeydown = e => {
  if (e.key === "Escape") window.nsh.postMessage("close");
  if (e.key === "0") reset();
  if (e.key === "+" || e.key === "=") scale(1.25);
  if (e.key === "-") scale(0.8);
  if (e.key === "ArrowRight") x -= 40;
  if (e.key === "ArrowLeft") x += 40;
  if (e.key === "ArrowUp") y += 40;
  if (e.key === "ArrowDown") y -= 40;
  draw();
};
window.onmessage = e => {
  if (e.data === "reset") reset();
  else if (e.data === "in") scale(1.25);
  else if (e.data === "out") scale(0.8);
};`, '<img draggable="false" alt="Mermaid" src="' + encodeURI(vector) + '">');
}
