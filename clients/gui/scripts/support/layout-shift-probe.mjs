// 布局偏移（Layout Shift / CLS）通用探针：
// 1. 通过 PerformanceObserver 在首字节前注入，记录全过程偏移（含 load 与交互后 flow），
//    保留具体挪动元素的结构选择器、from -> to 坐标、是否可交互与 hadRecentInput 标记；
// 2. 可选通过 CDP 模拟弱网（Slow 4G / 3G）、禁用缓存与移动端 4× CPU 节流；
// 3. 可选在录屏画面上对挪动元素闪烁红框，并通过 ffmpeg 合成 before/after 左右对比视频。
import { writeVideoManifest } from "./audit-video.mts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** DevTools 预设网络节流参数（吞吐量单位：bytes/s）。 */
export const NETWORK_PRESETS = Object.freeze({
  slow4g: Object.freeze({
    latency: 562.5,
    downloadThroughput: (1.6 * 1024 * 1024 * 0.9) / 8,
    uploadThroughput: (750 * 1024 * 0.9) / 8,
  }),
  "3g": Object.freeze({
    latency: 2000,
    downloadThroughput: (500 * 1024 * 0.8) / 8,
    uploadThroughput: (500 * 1024 * 0.8) / 8,
  }),
});

export const DEFAULT_AUDIT_WIDTHS = Object.freeze({
  desktop: Object.freeze([1440, 900]),
  mobile: Object.freeze([390, 844]),
});

/** 将名称规整为安全的文件名片段。 */
export function slugifyName(input) {
  return (
    String(input || "")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "view"
  );
}

/**
 * 注入到浏览器页面的初始化脚本（在业务脚本之前运行）。
 * 选择器路径仅含标签、id、类名、data-testid/data-slot/role，绝不采集页面文本，避免把用户或不可信内容写进报告。
 */
export function layoutShiftInitScript(options = {}) {
  const { outline = false, initialPhase = "load" } = options;
  window.__arealLayoutShifts = [];
  window.__arealLayoutShiftPhase = initialPhase;

  const selectorFor = (el) => {
    let part = el.tagName.toLowerCase();
    if (el.id) part += `#${el.id}`;
    const testId = el.getAttribute("data-testid");
    if (testId) part += `[data-testid=${JSON.stringify(testId)}]`;
    const slot = el.getAttribute("data-slot");
    if (slot) part += `[data-slot=${JSON.stringify(slot)}]`;
    const role = el.getAttribute("role");
    if (role && !testId && !slot) part += `[role=${JSON.stringify(role)}]`;
    const classes =
      typeof el.className === "string"
        ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3)
        : [];
    if (classes.length) part += `.${classes.join(".")}`;
    return part;
  };

  const describeNode = (node) => {
    if (!node) return "(removed)";
    let el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return node.nodeName;
    const parts = [];
    for (let depth = 0; el && depth < 4; depth += 1, el = el.parentElement) {
      parts.unshift(selectorFor(el));
      if (el === document.body) break;
    }
    return parts.join(" > ");
  };

  const toRect = (r) =>
    r
      ? {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
        }
      : null;

  const flashOutline = (rect) => {
    if (!outline || !rect || !document.documentElement) return;
    if (rect.width <= 0 || rect.height <= 0) return;
    const box = document.createElement("div");
    box.setAttribute("data-areal-shift-outline", "true");
    box.style.cssText =
      `position:fixed;left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px;` +
      "outline:3px solid #ff2d2d;background:rgba(255,45,45,.16);pointer-events:none;z-index:2147483647;transition:opacity .4s .5s";
    document.documentElement.appendChild(box);
    requestAnimationFrame(() => requestAnimationFrame(() => (box.style.opacity = "0")));
    setTimeout(() => box.remove(), 1200);
  };

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const sources = (entry.sources || []).map((src) => {
          const el = src.node && (src.node.nodeType === 1 ? src.node : src.node.parentElement);
          const from = toRect(src.previousRect);
          const to = toRect(src.currentRect);
          if (!entry.hadRecentInput) flashOutline(src.currentRect);
          return {
            node: describeNode(src.node),
            interactive: Boolean(
              el &&
              el.closest(
                "a,button,input,select,textarea,[role=button],[role=tab],[role=link],[role=menuitem],[role=option],[contenteditable=true]",
              ),
            ),
            from,
            to,
            deltaX: from && to ? to.x - from.x : 0,
            deltaY: from && to ? to.y - from.y : 0,
            deltaW: from && to ? to.w - from.w : 0,
            deltaH: from && to ? to.h - from.h : 0,
          };
        });
        window.__arealLayoutShifts.push({
          t: Math.round(entry.startTime),
          phase: window.__arealLayoutShiftPhase || "load",
          value: Number(entry.value.toFixed(4)),
          afterInput: Boolean(entry.hadRecentInput),
          sources,
        });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {
    // 浏览器不支持 layout-shift 时保持空数组，不阻断页面启动。
  }
}

/** 在导航前安装布局偏移监听器。 */
export async function installLayoutShiftObserver(page, options = {}) {
  await page.addInitScript(layoutShiftInitScript, {
    outline: Boolean(options.outline),
    initialPhase: options.initialPhase || "load",
  });
}

/** 切换后续记录的阶段标签（如 load / steady / flow:<name>）。 */
export async function setLayoutShiftPhase(page, phase) {
  await page.evaluate((nextPhase) => {
    window.__arealLayoutShiftPhase = nextPhase;
  }, phase);
}

/** 读取当前页面累计的布局偏移明细。 */
export async function readLayoutShifts(page) {
  return await page.evaluate(() => window.__arealLayoutShifts || []);
}

/** 通过 CDP 应用弱网、禁缓存与 CPU 节流。 */
export async function applyNetworkAndCpuThrottle(
  context,
  page,
  { network = "slow4g", disableCache = true, cpuThrottleRate = 1 } = {},
) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  if (disableCache) {
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  }
  if (network && network !== "none" && network !== "off") {
    const preset = NETWORK_PRESETS[network];
    if (!preset) {
      throw new Error(
        `未知网络节流预设 "${network}"，可选：${Object.keys(NETWORK_PRESETS).join(", ")}, none`,
      );
    }
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      ...preset,
    });
  }
  if (cpuThrottleRate > 1) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottleRate });
  }
  return cdp;
}

/**
 * 按 Chrome 官方 session window 算法计算 CLS：
 * 相邻偏移间隔 <= 1000ms、窗口总时长 <= 5000ms，取最大窗口之和。
 */
export function computeSessionWindowCls(shifts, { phase, includeAfterInput = false } = {}) {
  const filtered = (shifts || [])
    .filter((entry) => (includeAfterInput ? true : !entry.afterInput))
    .filter((entry) => {
      if (!phase) return true;
      if (typeof phase === "function") return phase(entry.phase);
      return entry.phase === phase;
    })
    .slice()
    .sort((a, b) => a.t - b.t);

  let best = 0;
  let sum = 0;
  let windowStart = -Infinity;
  let lastTime = -Infinity;
  for (const entry of filtered) {
    if (entry.t - lastTime > 1000 || entry.t - windowStart > 5000) {
      sum = 0;
      windowStart = entry.t;
    }
    sum += entry.value;
    lastTime = entry.t;
    if (sum > best) best = sum;
  }
  return Number(best.toFixed(4));
}

/** 计算单条偏移记录中元素的最大位移像素（横向或纵向）。 */
export function maxMovePixels(shift) {
  let maxPx = 0;
  for (const src of shift?.sources || []) {
    const dx = Math.abs(src.deltaX ?? (src.from && src.to ? src.to.x - src.from.x : 0));
    const dy = Math.abs(src.deltaY ?? (src.from && src.to ? src.to.y - src.from.y : 0));
    maxPx = Math.max(maxPx, dx, dy);
  }
  return maxPx;
}

/**
 * 将偏移按用户感知分级：
 * - after-input: 500ms 内紧随用户输入，通常属于预期响应但仍需人工复核
 * - mis-tap: 无用户输入却移动了可交互控件（最容易导致误点）
 * - jump: 明显内容跳动（score >= 0.01 或位移 >= 4px）
 * - jitter: 小幅微抖动
 */
export function classifyShiftSeverity(shift) {
  if (shift?.afterInput) return "after-input";
  if ((shift?.sources || []).some((src) => src.interactive)) return "mis-tap";
  if ((shift?.value || 0) >= 0.01 || maxMovePixels(shift) >= 4) return "jump";
  return "jitter";
}

/** 汇总单次视图或流程的布局偏移指标与高频根因元素。 */
export function summarizeShifts(shifts = []) {
  const unexpected = shifts.filter((s) => !s.afterInput);
  const afterInput = shifts.filter((s) => s.afterInput);
  const counts = { "mis-tap": 0, jump: 0, jitter: 0, "after-input": afterInput.length };
  const byNode = new Map();

  for (const entry of unexpected) {
    const severity = classifyShiftSeverity(entry);
    counts[severity] += 1;
    for (const src of entry.sources || []) {
      const key = src.node || "(unknown)";
      const current = byNode.get(key) || {
        node: key,
        interactive: false,
        occurrences: 0,
        maxMovePx: 0,
        totalValue: 0,
        phases: new Set(),
      };
      current.interactive = current.interactive || Boolean(src.interactive);
      current.occurrences += 1;
      const movePx = Math.max(
        Math.abs(src.deltaX ?? (src.from && src.to ? src.to.x - src.from.x : 0)),
        Math.abs(src.deltaY ?? (src.from && src.to ? src.to.y - src.from.y : 0)),
      );
      current.maxMovePx = Math.max(current.maxMovePx, movePx);
      current.totalValue = Number((current.totalValue + entry.value).toFixed(4));
      current.phases.add(entry.phase);
      byNode.set(key, current);
    }
  }

  const topSources = [...byNode.values()]
    .map((item) => ({ ...item, phases: [...item.phases] }))
    .sort((a, b) => b.totalValue - a.totalValue || b.maxMovePx - a.maxMovePx)
    .slice(0, 12);

  return {
    loadCls: computeSessionWindowCls(shifts, { phase: "load" }),
    flowCls: computeSessionWindowCls(shifts, { phase: (p) => p !== "load" }),
    totalCls: computeSessionWindowCls(shifts),
    totalShifts: shifts.length,
    unexpectedShifts: unexpected.length,
    afterInputShifts: afterInput.length,
    interactiveShifts: counts["mis-tap"],
    severityCounts: counts,
    topSources,
  };
}

/** 渲染结构化 Markdown 巡检报告。 */
export function renderLayoutShiftMarkdown(label, results, metadata = {}) {
  const lines = [`# Layout Shift Audit: ${label}`, ""];
  if (metadata.network || metadata.surface) {
    lines.push(
      `- **Surface:** ${metadata.surface || "Web Workbench"}`,
      `- **Network / Cache:** ${metadata.network || "none"} / cache disabled`,
      `- **Recorded At:** ${metadata.recordedAt || new Date().toISOString()}`,
      "",
    );
  }
  lines.push(
    "| Scenario | Width | Load CLS | Flow CLS | Unexpected | Mis-tap | After input | Video |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
  );
  for (const item of results) {
    const s = item.summary || summarizeShifts(item.shifts || []);
    lines.push(
      `| ${item.name} | ${item.width} | ${s.loadCls} | ${s.flowCls} | ${s.unexpectedShifts} | ${s.interactiveShifts} | ${s.afterInputShifts} | ${item.video ? `\`${item.video}\`` : "—"} |`,
    );
  }
  for (const item of results) {
    lines.push("", `## ${item.name} (${item.width})`, "");
    if (item.error) lines.push(`**Error:** ${item.error}`, "");
    const shifts = item.shifts || [];
    if (!shifts.length) {
      lines.push("No layout shifts recorded.");
      continue;
    }
    for (const shift of shifts) {
      const severity = classifyShiftSeverity(shift);
      const tags = [
        severity,
        shift.phase,
        shift.afterInput && "after-input",
        (shift.sources || []).some((x) => x.interactive) && "interactive",
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`- **${shift.t}ms**, score \`${shift.value}\` (${tags})`);
      for (const src of shift.sources || []) {
        const move =
          src.from && src.to
            ? `(${src.from.x},${src.from.y} ${src.from.w}×${src.from.h}) → (${src.to.x},${src.to.y} ${src.to.w}×${src.to.h}, Δx=${src.deltaX ?? src.to.x - src.from.x}, Δy=${src.deltaY ?? src.to.y - src.from.y})`
            : "";
        lines.push(`  - \`${src.node}\` ${move}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 将 beforeDir 与 afterDir 中同名的 .webm 录屏左右拼接为对比 .mp4。
 * 依赖本机 ffmpeg；若不存在或无同名视频则返回明确诊断，不静默忽略。
 */
export function compareLayoutShiftVideos(beforeDir, afterDir, outDir, runId) {
  const probe = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    throw new Error("未检测到 ffmpeg，无法合成 before/after 左右对比视频。");
  }
  mkdirSync(outDir, { recursive: true });
  const beforeFiles = existsSync(beforeDir)
    ? readdirSync(beforeDir).filter((file) => file.endsWith(".webm"))
    : [];
  const outputs = [];
  const pairs = [];
  for (const file of beforeFiles) {
    const afterFile = join(afterDir, file);
    if (!existsSync(afterFile)) continue;
    const dest = join(outDir, file.replace(/\.webm$/, ".mp4"));
    const result = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        join(beforeDir, file),
        "-i",
        afterFile,
        "-filter_complex",
        "[0:v]pad=iw+24:ih:0:0:white[l];[l][1:v]hstack=inputs=2,pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-c:v",
        "libx264",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        dest,
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`ffmpeg 合成 ${file} 失败：${result.stderr || result.stdout || "unknown"}`);
    }
    outputs.push(dest);
    pairs.push({ before: join(beforeDir, file), after: afterFile, sideBySide: dest });
  }
  writeVideoManifest(outDir, { comparisons: pairs }, runId);
  return outputs;
}
