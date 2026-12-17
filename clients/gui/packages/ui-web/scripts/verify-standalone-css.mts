import assert from "node:assert/strict";
import postcss from "postcss";
export function verifyStandaloneCss(css) {
  const tree = postcss.parse(css);
  // Base UI 在定位与展开时写入几何变量，动画观察器按可见性切换播放状态。
  const known = new Set([
    "--collapsible-panel-height",
    "--transform-origin",
    "--available-width",
    "--anchor-width",
    "--available-height",
    "--visible-animation-state",
  ]);
  tree.walkAtRules((rule) => {
    assert(
      !["tailwind", "apply", "reference", "theme", "source", "custom-variant", "import"].includes(
        rule.name,
      ),
      rule.toString(),
    );
    if (rule.name === "property") known.add(rule.params);
    if (rule.name === "keyframes") assert.match(rule.params, /^aui-/);
  });
  tree.walkDecls((decl) => {
    if (decl.prop.startsWith("--")) known.add(decl.prop);
  });
  const missing = new Set();
  tree.walkDecls((decl) => {
    for (const [, key, fallback] of decl.value.matchAll(/var\(\s*(--[\w-]+)\s*([,)])/g))
      if (fallback !== "," && !known.has(key)) missing.add(key);
  });
  tree.walkRules((rule) => {
    for (const selector of rule.selectors)
      assert(
        !/^(?:\*|html|body|button|\[data-slot[^\]]*\]|\.(?:flex|grid|block|hidden|inline-flex|(?:bg|text|size|gap|p|w|h)-[^ ]+))$/.test(
          selector,
        ),
        selector,
      );
  });
  assert(!css.includes("--tw-"));
  assert.deepEqual([...missing], []);
}
