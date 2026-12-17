import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { OpenSettingsContext } from "./settings/openSettingsContext.js";
import {
  ComposerModelMenu,
  composerModelOption,
  resolveEffortSliderIndex,
  shouldClearCommittedEffort,
  shouldRestoreComposerFocus,
} from "./ComposerModelMenu.js";

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
}));

const menu = vi.hoisted(() => ({
  expanded: false,
  actions: new Map<string, () => void>(),
}));

vi.mock("./components/ui/popover.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./components/ui/popover.js")>();
  return {
    ...original,
    PopoverContent: (props: ComponentProps<typeof original.PopoverContent>) =>
      menu.expanded ? createElement("div", null, props.children) : null,
  };
});

vi.mock("./components/ui/tooltip.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./components/ui/tooltip.js")>();
  return {
    ...original,
    TooltipTrigger: (props: ComponentProps<typeof original.TooltipTrigger>) => props.render,
  };
});

vi.mock("./components/ui/button.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./components/ui/button.js")>();
  return {
    ...original,
    Button: (props: ComponentProps<typeof original.Button>) => {
      const label = props["aria-label"];
      if (label && props.onClick) {
        const onClick = props.onClick;
        menu.actions.set(label, () => Reflect.apply(onClick, undefined, []));
      }
      return createElement(original.Button, props);
    },
  };
});

const catalog = ["direct", "relay"].map((providerId) => ({
  providerId,
  providerName: `Configured ${providerId}`,
  modelId: "family/shared-model",
  displayName: "Shared model",
  capabilities: { reasoning: false },
}));

function render(value: string) {
  return renderToStaticMarkup(
    createElement(ComposerModelMenu, {
      options: catalog.map(composerModelOption),
      value,
      onChange: vi.fn(),
      onClose: vi.fn(),
    }),
  );
}

describe("composer model provider identity", () => {
  it("preserves distinct providers and model IDs containing slashes without mutating the catalog", () => {
    const original = structuredClone(catalog);
    const options = catalog.map(composerModelOption);
    expect(options.map((option) => option.value)).toEqual([
      "direct/family/shared-model",
      "relay/family/shared-model",
    ]);
    expect(options.map((option) => option.providerId)).toEqual(["direct", "relay"]);
    expect(catalog).toEqual(original);
  });

  it.each(["direct", "relay"])(
    "shows only the model name for %s while keeping its configured provider name in the description",
    (provider) => {
      const markup = render(`${provider}/family/shared-model`);
      expect(markup).toContain(`aria-description="Shared model · Configured ${provider}"`);
      expect(markup.replace(/<[^>]*>/g, "")).toBe("Shared model");
    },
  );

  it("shows an independent effort trigger for a non-reasoning model and preserves custom values", () => {
    const markup = renderToStaticMarkup(
      createElement(ComposerModelMenu, {
        options: catalog.map(composerModelOption),
        value: "direct/family/shared-model",
        effort: "custom-effort",
        onEffortChange: vi.fn(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(markup).toContain('aria-label="chat.composer.chooseModel · Shared model"');
    expect(markup).toContain('aria-label="chat.composer.chooseEffort · custom-effort"');
    expect(markup).toContain('aria-description="custom-effort"');
  });

  it("does not invent a provider for an implicit legacy default", () => {
    const option = composerModelOption({ modelId: "legacy" });
    expect(option.value).toBe("");
    expect(option.providerId).toBeUndefined();
    const markup = renderToStaticMarkup(
      createElement(ComposerModelMenu, {
        options: [option],
        value: "",
        onChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(markup).not.toContain('class="composer-model-provider"');
  });
});

describe("composer reasoning capabilities", () => {
  it.each([
    { name: "explicit empty options", reasoning: true, options: [], known: true, expected: [] },
    {
      name: "restricted options",
      reasoning: true,
      options: ["low", "high"],
      known: true,
      expected: ["low", "high"],
    },
    {
      name: "unknown options",
      reasoning: true,
      options: [],
      known: false,
      expected: ["none", "low", "medium", "high", "xhigh"],
    },
    {
      name: "unsorted legacy options",
      reasoning: true,
      options: ["none", "medium", "low", "high", "xhigh"],
      known: true,
      expected: ["none", "low", "medium", "high", "xhigh"],
    },
    {
      name: "full unsorted options with duplicates",
      reasoning: true,
      options: ["high", "max", "low", "none", "low", "minimal", "xhigh", "medium"],
      known: true,
      expected: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    },
    {
      name: "non-reasoning model",
      reasoning: false,
      options: ["high"],
      known: true,
      expected: [],
    },
  ])(
    "offers only supported choices for $name and keeps Fast independent",
    ({ reasoning, options, known, expected }) => {
      const option = composerModelOption({
        providerId: "terra",
        modelId: "model",
        reasoningEffortOptions: options,
        capabilities: {
          reasoning,
          ...(known ? { reasoningEffortOptions: options } : {}),
        },
      });
      expect(option.effortsKnown).toBe(known);
      const onEffortChange = vi.fn();
      const onServiceTierChange = vi.fn();
      menu.expanded = true;
      menu.actions.clear();
      try {
        const markup = renderToStaticMarkup(
          createElement(ComposerModelMenu, {
            options: [option],
            value: option.value,
            effort: "default",
            onEffortChange,
            onServiceTierChange,
            onChange: vi.fn(),
            onClose: vi.fn(),
          }),
        );
        const choices = [...markup.matchAll(/aria-label="chat\.composer\.effort\.([a-z]+)"/g)].map(
          (match) => match[1],
        );
        expect(choices).toEqual(expected);
        expect(markup.includes("composer-slider-shell")).toBe(expected.length > 0);
        expect(markup).toContain("chat.composer.serviceDefault");
        expect(menu.actions.has("chat.composer.enableFast")).toBe(true);
        menu.actions.get("chat.composer.enableFast")?.();
        expect(onServiceTierChange).toHaveBeenCalledWith("fast");
        expect(onEffortChange).not.toHaveBeenCalled();
        for (const choice of expected) {
          menu.actions.get(`chat.composer.effort.${choice}`)?.();
        }
        expect(onEffortChange.mock.calls).toEqual(expected.map((choice) => [choice]));
      } finally {
        menu.expanded = false;
        menu.actions.clear();
      }
    },
  );
});

describe("composer confirmed Fast status", () => {
  it.each([undefined, "default", "fast"])("shows requested Fast only for %s", (serviceTier) => {
    const markup = renderToStaticMarkup(
      createElement(ComposerModelMenu, {
        options: catalog.map(composerModelOption),
        value: "direct/family/shared-model",
        effort: "max",
        serviceTier,
        onServiceTierChange: vi.fn(),
        onEffortChange: vi.fn(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    const expectedEffort =
      serviceTier === "fast" ? "Fast · chat.composer.effort.max" : "chat.composer.effort.max";
    expect(markup.includes("Fast · chat.composer.effort.max")).toBe(serviceTier === "fast");
    expect(markup).toContain(`aria-label="chat.composer.chooseEffort · ${expectedEffort}"`);
  });

  it("keeps triggers visually enabled while pending to prevent composer flicker and guards clicks", () => {
    const onEffortChange = vi.fn();
    menu.expanded = true;
    menu.actions.clear();
    try {
      const option = composerModelOption({
        providerId: "terra",
        modelId: "model",
        reasoningEffortOptions: ["none", "low", "medium", "high"],
        capabilities: {
          reasoning: true,
          reasoningEffortOptions: ["none", "low", "medium", "high"],
        },
      });
      const markup = renderToStaticMarkup(
        createElement(ComposerModelMenu, {
          options: [option],
          value: option.value,
          effort: "default",
          pending: true,
          onEffortChange,
          onChange: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      expect(markup).toContain('aria-busy="true"');
      expect(markup).toContain('aria-disabled="true"');
      expect(markup).not.toMatch(/<button\b[^>]*\sdisabled(?=[\s=>])/);
      menu.actions.get("chat.composer.effort.low")?.();
      expect(onEffortChange).not.toHaveBeenCalled();
    } finally {
      menu.expanded = false;
      menu.actions.clear();
    }
  });
});

describe("unavailable model guidance", () => {
  it("lists configured unavailable models and opens model settings", () => {
    const openSettings = vi.fn();
    const options = [
      composerModelOption({
        providerId: "a",
        providerName: "Provider A",
        modelId: "alpha",
        available: false,
        credentialState: "unavailable",
      }),
      composerModelOption({
        providerId: "a",
        providerName: "Provider A",
        modelId: "alpha-2",
        available: false,
        credentialState: "unavailable",
      }),
      composerModelOption({
        providerId: "b",
        providerName: "Provider B",
        modelId: "beta",
        unavailableReason: "storageLocked",
      }),
    ];
    menu.expanded = true;
    menu.actions.clear();
    try {
      const markup = renderToStaticMarkup(
        createElement(
          OpenSettingsContext.Provider,
          { value: openSettings },
          createElement(ComposerModelMenu, {
            options,
            value: "",
            onChange: vi.fn(),
            onClose: vi.fn(),
          }),
        ),
      );
      for (const text of [
        "alpha",
        "Provider A",
        "缺少 API Key",
        "beta",
        "Provider B",
        "凭据暂时无法读取",
      ])
        expect(markup).toContain(text);
      expect(markup).toContain("alpha-2");
      expect(markup.match(/缺少 API Key/g)).toHaveLength(1);
      expect(markup).not.toContain('type="radio"');
      menu.actions.get("chat.composer.configureModels")?.();
      expect(openSettings).toHaveBeenCalledWith("providers");
    } finally {
      menu.expanded = false;
      menu.actions.clear();
    }
  });

  it("shows empty model guidance and opens settings from the indicator", () => {
    const openSettings = vi.fn();
    menu.actions.clear();
    const markup = renderToStaticMarkup(
      createElement(
        OpenSettingsContext.Provider,
        { value: openSettings },
        createElement(ComposerModelMenu, {
          options: [],
          value: "",
          onChange: vi.fn(),
          onClose: vi.fn(),
        }),
      ),
    );
    expect(markup).toMatch(
      /<[^>]+aria-label="chat\.composer\.noModelsGuidance"[^>]*>chat\.composer\.noModels</,
    );
    expect(markup).toMatch(/<button [^>]*aria-label="chat\.composer\.noModelsGuidance"/);
    expect(markup).toContain("data-composer-model");
    menu.actions.get("chat.composer.noModelsGuidance")?.();
    expect(openSettings).toHaveBeenCalledWith("providers");
    menu.actions.clear();
  });

  it("keeps the empty catalog fallback", () => {
    const markup = renderToStaticMarkup(
      createElement(ComposerModelMenu, {
        options: [],
        value: "",
        onChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(markup).toContain("chat.composer.noModels");
  });

  it("restores composer focus only when focus did not move to another control", () => {
    const triggerChild = {} as Element;
    const contentChild = {} as Element;
    const externalButton = {} as Element;
    const trigger = { contains: (node: Node | null) => node === triggerChild } as unknown as Node;
    const content = { contains: (node: Node | null) => node === contentChild } as unknown as Node;
    expect(shouldRestoreComposerFocus(trigger, content, null)).toBe(true);
    expect(shouldRestoreComposerFocus(trigger, content, triggerChild)).toBe(true);
    expect(shouldRestoreComposerFocus(trigger, content, contentChild)).toBe(true);
    expect(shouldRestoreComposerFocus(trigger, content, externalButton)).toBe(false);
  });

  it("holds committed effort by value across RPC resolution and option list refreshes", () => {
    const committed = { model: "p/m1", effort: "high" };
    const efforts = ["none", "low", "medium", "high", "xhigh"];
    // RPC 已返回 (committing=false) 但确认投影尚未到达 (pending=true, selectedEffort="xhigh")：必须维持在 high(3)，不弹回 xhigh(4)。
    expect(
      shouldClearCommittedEffort({
        committedEffort: committed,
        modelValue: "p/m1",
        selectedEffort: "xhigh",
        efforts,
        committing: false,
        pending: true,
      }),
    ).toBe(false);
    expect(
      resolveEffortSliderIndex({
        pointerIndex: null,
        committedEffort: committed,
        modelValue: "p/m1",
        efforts,
        confirmedIndex: 4,
      }),
    ).toBe(3);
    // 另一窗口在投影到达前将 [low, high] 刷新为 [low, medium, high]：仍解析到 high(2)，不会误显 medium(1)。
    expect(
      resolveEffortSliderIndex({
        pointerIndex: null,
        committedEffort: committed,
        modelValue: "p/m1",
        efforts: ["low", "medium", "high"],
        confirmedIndex: 0,
      }),
    ).toBe(2);
    // 档位列表不再包含该强度时退回权威索引并清理。
    expect(
      resolveEffortSliderIndex({
        pointerIndex: null,
        committedEffort: committed,
        modelValue: "p/m1",
        efforts: ["low", "medium"],
        confirmedIndex: 0,
      }),
    ).toBe(0);
    expect(
      shouldClearCommittedEffort({
        committedEffort: committed,
        modelValue: "p/m1",
        selectedEffort: "low",
        efforts: ["low", "medium"],
        committing: true,
        pending: true,
      }),
    ).toBe(true);
    // 投影到达后清理。
    expect(
      shouldClearCommittedEffort({
        committedEffort: committed,
        modelValue: "p/m1",
        selectedEffort: "high",
        efforts,
        committing: false,
        pending: true,
      }),
    ).toBe(true);
    // 保存失败/结束且未变更为目标档位时退回权威索引。
    expect(
      shouldClearCommittedEffort({
        committedEffort: committed,
        modelValue: "p/m1",
        selectedEffort: "xhigh",
        efforts,
        committing: false,
        pending: false,
      }),
    ).toBe(true);
    // 切换模型时立即失效。
    expect(
      resolveEffortSliderIndex({
        pointerIndex: null,
        committedEffort: committed,
        modelValue: "p/m2",
        efforts,
        confirmedIndex: 1,
      }),
    ).toBe(1);
    expect(
      shouldClearCommittedEffort({
        committedEffort: committed,
        modelValue: "p/m2",
        selectedEffort: "low",
        efforts,
        committing: true,
        pending: true,
      }),
    ).toBe(true);
  });

  it("reserves stable desktop width on effort trigger in normal and Fast modes", () => {
    const option = composerModelOption({
      providerId: "terra",
      modelId: "qwen38-individual-rl-multiview107-r5-s49-mtp",
      capabilities: {
        reasoning: true,
        reasoningEffortOptions: ["none", "low", "medium", "high", "xhigh"],
      },
    });
    const normalMarkup = renderToStaticMarkup(
      createElement(ComposerModelMenu, {
        options: [option],
        value: option.value,
        effort: "low",
        onEffortChange: vi.fn(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(normalMarkup).toContain("@md/composer:min-w-23");
    expect(normalMarkup).toContain("@xl/composer:max-w-68 @2xl/composer:max-w-85");

    const fastMarkup = renderToStaticMarkup(
      createElement(ComposerModelMenu, {
        options: [option],
        value: option.value,
        effort: "low",
        serviceTier: "fast",
        onEffortChange: vi.fn(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(fastMarkup).toContain("@md/composer:min-w-37");
    expect(fastMarkup).toContain("@md/composer:max-w-55 @2xl/composer:max-w-85");
  });
});

it("preserves a distinguishing suffix and exposes the entire model to assistive technology", () => {
  const name = "long-model-with-a-specific-user-selection";
  const markup = renderToStaticMarkup(
    createElement(ComposerModelMenu, {
      options: [composerModelOption({ ...catalog[0], displayName: name, modelId: name })],
      value: "direct/" + name,
      onChange: vi.fn(),
      onClose: vi.fn(),
    }),
  );
  expect(markup).toContain('aria-label="chat.composer.chooseModel · ' + name + '"');
  expect(markup.replace(/<[^>]*>/g, "")).toBe(name);
  expect(markup).toMatch(/>ection<\/span>/);
});
