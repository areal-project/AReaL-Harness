import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const defaultRoot = fileURLToPath(new URL("../", import.meta.url));
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (
            specifier === "./generated/palette.js" &&
            context.parentURL &&
            new URL(context.parentURL).pathname.endsWith("/src/theme.ts")
        ) {
            const search = new URL(context.parentURL).search;
            return nextResolve("./generated/palette.ts" + search, context);
        }
        return nextResolve(specifier, context);
    },
});

export async function computeNshTokens(uiTokensRoot = defaultRoot) {
    const sources = await Promise.all(
        [
            "tokens.json",
            "src/theme.ts",
            "src/generated/theme-defaults.ts",
            "src/generated/palette.ts",
        ].map((file) => readFile(resolve(uiTokensRoot, file), "utf8")),
    );
    const [tokensSource] = sources;
    const sourceSha256 = createHash("sha256").update(sources.join("\n")).digest("hex");
    const { foundation } = JSON.parse(tokensSource);
    const cacheKey = `?sha256=${sourceSha256}`;
    const { paletteVariables } = await import(
        pathToFileURL(resolve(uiTokensRoot, "src/theme.ts")).href + cacheKey
    );
    const { DEFAULT_THEME_INPUTS } = await import(
        pathToFileURL(resolve(uiTokensRoot, "src/generated/theme-defaults.ts")).href + cacheKey
    );
    function dimension(name: string, parents: string[] = []): number {
        assert(!parents.includes(name), "Circular dimension " + name);
        const token = foundation[name];
        assert(token, "Missing dimension " + name);
        const value = token.$value;
        const read = (key: string) => dimension(key, [...parents, name]);
        if (typeof value === "object" && value.unit === "px" && Number.isFinite(value.value)) {
            const scale = token.$extensions?.["build.areal.ui"]?.scale;
            return value.value * (scale ? read(scale) : 1);
        }
        if (typeof value === "number") return value;
        const alias = /^\{([\w-]+)\}$/.exec(value);
        if (alias) return read(alias[1]);
        const expression = value
            .replace(/var\(--([\w-]+)\)/g, (_: string, key: string) => read(key) + "px")
            .replace(
                /calc\((\d+)px ([+-]) (\d+)px\)/g,
                (_: string, a: string, op: string, b: string) =>
                    Number(a) + (op === "+" ? 1 : -1) * Number(b) + "px",
            )
            .replace(
                /max\((\d+)px, (\d+)px\)/g,
                (_: string, a: string, b: string) => Math.max(Number(a), Number(b)) + "px",
            );
        assert(/^\d+px$/.test(expression), "Unresolved dimension " + name);
        return Number(expression.slice(0, -2));
    }
    const seed = {
        spacing: {
            xs: dimension("spacing-1"),
            sm: dimension("spacing-2"),
            md: dimension("spacing-3"),
            lg: dimension("spacing-4"),
            xl: dimension("spacing-6"),
        },
        radius: {
            sm: dimension("radius-control"),
            md: dimension("radius-panel"),
            lg: dimension("radius-dialog"),
        },
        typography: {
            title: dimension("text-ui-xl"),
            subtitle: dimension("text-ui-lg"),
            body: dimension("text-ui-base"),
            meta: dimension("text-ui-sm"),
            micro: dimension("text-ui-xs"),
        },
    };
    type RGB = number[];
    const hex = (rgb: RGB) =>
        "#" +
        rgb
            .map((v) =>
                Math.round(Math.min(255, Math.max(0, v)))
                    .toString(16)
                    .padStart(2, "0"),
            )
            .join("");
    function channels(color: string) {
        assert(/^#[\da-f]{6}$/i.test(color), "Unresolved color " + color);
        return color
            .slice(1)
            .match(/../g)!
            .map((c) => parseInt(c, 16));
    }
    const mix = (a: RGB, b: RGB, t: number) => a.map((v, i) => v * t + b[i] * (1 - t));
    const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const gamma = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
    // OKLab 的最后一步是线性变换，可直接在 LMS 立方根空间内插后逆变换。
    function oklab(a: RGB, b: RGB, t: number) {
        function lms(rgb: RGB) {
            const [r, g, blue] = rgb.map((v) => linear(v / 255));
            return [
                0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * blue,
                0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * blue,
                0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * blue,
            ].map(Math.cbrt);
        }
        const [l, m, s] = mix(lms(a), lms(b), t).map((v) => v ** 3);
        return [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ].map((v) => gamma(v) * 255);
    }
    function contrast(a: string, b: string) {
        const luminance = (c: string) =>
            channels(c)
                .map((v) => linear(v / 255))
                .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0) + 0.05;
        const ratio = luminance(a) / luminance(b);
        return Math.max(ratio, 1 / ratio);
    }
    const roles = {
        bg: "background",
        sidebarBg: "sidebar",
        surface: "surface",
        surfaceElevated: "surface-elevated",
        border: "border",
        borderStrong: "border-hover",
        text: "foreground",
        muted: "foreground-subtle",
        accent: "primary",
        accentText: "primary-foreground",
        userBubble: "user-message",
        userBorder: "border-subtle",
        pillBg: "surface-tertiary",
        warningBg: "surface-elevated",
        warningText: "status-attention",
        successBg: "surface-elevated",
        successText: "status-success",
    };
    function theme(mode: "light" | "dark", variables: Record<string, string>) {
        const background = channels(DEFAULT_THEME_INPUTS[mode].background);
        function color(value: string, path: string[]): RGB {
            const ref = /^var\((--[\w-]+)\)$/.exec(value);
            if (ref) return resolveRole(ref[1], path);
            const rgb = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(value);
            if (rgb) return mix(rgb.slice(1, 4).map(Number), background, Number(rgb[4]));
            const parts =
                /^color-mix\(in (srgb|oklab), (.+) ([\d.]+)%, (transparent|#[\da-fA-F]{6})\)$/.exec(
                    value,
                );
            if (!parts) return channels(value);
            const a = color(parts[2], path),
                weight = Number(parts[3]) / 100;
            if (parts[4] === "transparent") return mix(a, background, weight);
            return (parts[1] === "oklab" ? oklab : mix)(a, channels(parts[4]), weight);
        }
        function resolveRole(name: string, path: string[]): RGB {
            assert(!path.includes(name), "Circular role " + name);
            const token = foundation[name.slice(2)];
            const value =
                variables[name] ??
                (mode === "dark" ? token?.$extensions?.["build.areal.ui"]?.dark : undefined) ??
                token?.$value;
            assert(typeof value === "string", "Missing role " + name);
            return color(value, [...path, name]);
        }
        const read = (role: string) => hex(resolveRole("--color-" + role, []));
        const semantic = Object.fromEntries(
            [
                ...new Set([
                    ...Object.values(roles),
                    "input-border-focused",
                    "navigation-selected",
                    "composer",
                    "menu",
                ]),
            ].map((role) => [role, read(role)]),
        );
        const palette = Object.fromEntries(
            Object.entries(roles).map(([key, role]) => [key, semantic[role]]),
        );
        // 状态色用于小字号正文时，以同主题前景补足对比度，语义层保留原色。
        for (const key of ["warning", "success"]) {
            const ink = channels(palette[key + "Text"]);
            for (
                let i = 1;
                i <= 100 && contrast(palette[key + "Text"], palette[key + "Bg"]) < 4.5;
                i++
            )
                palette[key + "Text"] = hex(mix(channels(palette.text), ink, i / 100));
        }
        return {
            semantic,
            component: {
                palette,
                sidebar: {
                    background: palette.sidebarBg,
                    selected: semantic["navigation-selected"],
                },
                panel: palette.surface,
                composer: semantic.composer,
                button: { background: palette.accent, foreground: palette.accentText },
                popup: semantic.menu,
                focus: semantic["input-border-focused"],
            },
        };
    }
    const variables = (mode: "light" | "dark") =>
        paletteVariables(
            { ...DEFAULT_THEME_INPUTS[mode], translucentSidebar: false },
            mode === "dark",
        );
    const light = theme("light", variables("light")),
        dark = theme("dark", variables("dark"));
    const stringify = (value: unknown) => JSON.stringify(value, null, 2);
    const manifest =
        stringify({
            sourceSha256,
            seed,
            semantic: { light: light.semantic, dark: dark.semantic },
            component: { light: light.component, dark: dark.component },
        }) + "\n";
    const moduleSource = `// 由 @areal/ui-tokens 生成，源 SHA-256 ${sourceSha256}
export const tokens = ${stringify(seed)} as const;

export type SurfacePalette = {
${Object.keys(roles)
    .map((k) => "  " + k + ": string;")
    .join("\n")}
};

const LIGHT_PALETTE: SurfacePalette = ${stringify(light.component.palette)};
const DARK_PALETTE: SurfacePalette = ${stringify(dark.component.palette)};

export function surfacePalette(scheme: "light" | "dark"): SurfacePalette {
  return scheme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
}
`;
    return {
        themeJson: manifest,
        tokensTs: moduleSource,
        sourceSha256,
        seed,
        light,
        dark,
        theme,
        variables,
        contrast,
        DEFAULT_THEME_INPUTS,
    };
}

function checkBytes(actual: Buffer, expected: string, file: string) {
    assert(actual.equals(Buffer.from(expected)), "Regenerate " + file);
}
if (import.meta.main) {
    const computed = await computeNshTokens(defaultRoot);
    if (process.argv.includes("--test")) {
        test("dimensions at default scale", () => {
            assert.deepEqual(Object.values(computed.seed.spacing), [4, 8, 12, 16, 24]);
            assert.deepEqual(Object.values(computed.seed.radius), [10, 12, 16]);
            assert.deepEqual(Object.values(computed.seed.typography), [18, 16, 14, 12, 11]);
        });
        for (const [mode, output] of [
            ["light", computed.light],
            ["dark", computed.dark],
        ] as const)
            test(mode + " contrast", () => {
                const p = output.component.palette;
                assert.equal(p.bg, computed.DEFAULT_THEME_INPUTS[mode].background);
                for (const [fg, bg] of [
                    ["text", "bg"],
                    ["muted", "bg"],
                    ["accentText", "accent"],
                    ["warningText", "warningBg"],
                    ["successText", "successBg"],
                ])
                    assert(computed.contrast(p[fg], p[bg]) >= 4.5, fg);
                assert(computed.contrast(output.component.focus, p.bg) >= 3);
            });
        test("missing and unresolved roles", () => {
            const vars = computed.variables("light");
            delete vars["--color-surface"];
            assert.throws(() => computed.theme("light", vars), /Missing role/);
            vars["--color-surface"] = "var(--color-surface)";
            assert.throws(() => computed.theme("light", vars), /Circular role/);
        });
        test("tampered outputs", () => {
            for (const content of [computed.themeJson, computed.tokensTs])
                assert.throws(
                    () => checkBytes(Buffer.from(content + " "), content, "test"),
                    /Regenerate/,
                );
        });
    } else {
        for (const file of ["foundation", "themes", "tailwind-theme"]) {
            await writeFile(
                resolve(defaultRoot, "dist", file + ".css"),
                await readFile(resolve(defaultRoot, "src/generated", file + ".css")),
            );
        }
        await writeFile(
            resolve(defaultRoot, "dist/nsh-export.js"),
            "export function exportNshTokens() { return " +
                JSON.stringify({
                    themeJson: computed.themeJson,
                    tokensTs: computed.tokensTs,
                    sourceSha256: computed.sourceSha256,
                }) +
                "; }\n",
        );
        await writeFile(
            resolve(defaultRoot, "dist/nsh-export.d.ts"),
            "export declare function exportNshTokens(): { themeJson: string; tokensTs: string; sourceSha256: string };\n",
        );
    }
}
