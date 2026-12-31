import { Scroll, Text, View, signal } from "nsh";
import { Button, Input } from "nsh/base";
import { Trash2 } from "nsh-icon-lucide";
import type { SlotContext } from "../../../shared/slotContext";
import type { FeaturePluginModule } from "../../../shared/slotRegistry";
import { IconButton, SurfaceButton } from "../../../ui-kit/SurfacePrimitives";
import { bookmarksI18n } from "../i18n";
import { createBookmarksModel, parseReference, reference } from "../model";

interface Navigation {
  toggleTab(key: `plugin:${string}`): void;
  openFile(path: string, line?: number): void;
}

const canAct = (ctx: SlotContext) => ctx.isCurrent() && !ctx.focusScope.isComposing();

function renderPane(ctx: SlotContext, navigation: Navigation) {
  const model = createBookmarksModel(ctx);
  const path = signal("");
  const label = signal("");
  const note = signal("");
  const { t } = ctx;

  async function add() {
    if (!canAct(ctx) || !model.writable()) return;
    const location = parseReference(path());
    if (!location || [...label()].length > 160 || [...note()].length > 2000) {
      model.error.set("invalid");
      return;
    }
    const saved = await model.upsert({
      ...location, bookmarkId: crypto.randomUUID().toLowerCase(), label: label().trim(), note: note(),
    });
    if (saved && ctx.isCurrent()) {
      path.set("");
      label.set("");
      note.set("");
      model.query.set("");
    }
  }

  function field(key: string, value: typeof path, submit = false) {
    return (
      <Input testID={"bookmarks." + key}
        class="rounded-(--radius-nav) border border-input bg-background text-foreground px-2 py-1.5 focus:border-ring"
        placeholder={t(key)} accessibilityLabel={t(key)} value={value()}
        readonly={submit && Boolean(model.pending())}
        onChange={event => value.set(event.value)}
        onCompositionChange={event => ctx.focusScope.setComposing(event.composing)}
        onBlur={() => ctx.focusScope.setComposing(false)}
        onSubmit={() => { if (submit) void add(); }} />
    );
  }

  return (
    <View testID="bookmarks.pane" class="flex-1 min-h-0 gap-2 p-3 bg-background">
      {field("search", model.query)}
      {() => model.readOnly() ? <Text class="text-xs text-muted-foreground">{t("readOnly")}</Text> : (
        <View class="gap-2 py-2 border-b border-border">
          {field("path", path, true)}
          {field("label", label, true)}
          {field("note", note, true)}
          <View class="flex-row justify-end">
            <SurfaceButton testID="bookmarks.add" label={t("add")} variant="primary"
              disabled={!model.writable() || !path().trim()} onPress={() => void add()} />
          </View>
        </View>
      )}
      {() => model.status() === "offline" ? (
        <View class="flex-row items-center gap-2">
          <Text role="status" class="text-xs text-muted-foreground">{t("offline")}</Text>
          <SurfaceButton compact label={t("retry")} onPress={() => void model.connect()} />
        </View>
      ) : null}
      {() => {
        const error = model.error();
        return error ? (
          <View class="gap-1">
            <Text role="alert" class="text-xs text-warning whitespace-normal">{t(error)}</Text>
            {error === "unknown" ? <SurfaceButton compact label={t("check")}
              onPress={() => void model.checkReceipt()} /> : null}
          </View>
        ) : null;
      }}
      <Scroll class="flex-1 min-h-0">
        {() => {
          const items = model.rows();
          if (!items.length) return (
            <Text testID="bookmarks.empty" class="text-sm text-muted-foreground text-center p-3 whitespace-normal">
              {t(model.status() === "loading" ? "loading" : model.query().trim() ? "noResults" : "empty")}
            </Text>
          );
          return items.map(item => (
            <View class="flex-row items-center gap-2 py-2 border-b border-border">
              <Button testID="bookmarks.jump" class="flex-1 min-w-0 gap-1 items-start"
                accessibilityLabel={reference(item)} onPress={() => {
                  if (canAct(ctx)) navigation.openFile(item.filePath, item.lineNumber ?? undefined);
                }}>
                {item.label ? <Text class="text-sm font-semibold text-foreground truncate">{item.label}</Text> : null}
                <Text class="text-xs font-mono text-primary whitespace-normal">{reference(item)}</Text>
                {item.note ? <Text class="text-xs text-muted-foreground whitespace-normal">{item.note}</Text> : null}
              </Button>
              {() => model.readOnly() ? null : (
                <IconButton testID="bookmarks.remove" icon={Trash2}
                  accessibilityLabel={t("remove", reference(item))} disabled={!model.writable()}
                  onPress={() => { if (canAct(ctx)) void model.remove(item.bookmarkId); }} />
              )}
            </View>
          ));
        }}
      </Scroll>
    </View>
  );
}

export function bookmarksPlugin(navigation: Navigation): FeaturePluginModule {
  return {
    i18n: bookmarksI18n.catalog,
    rightPaneTabs: { bookmarks: ctx => renderPane(ctx, navigation) },
    commandActions: {
      "toggle-bookmarks": ctx => {
        if (canAct(ctx)) navigation.toggleTab("plugin:bookmarks");
      },
    },
  };
}
