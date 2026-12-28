import { localizedStatus } from "../../shared/i18n";
import type { SettingsLocale } from "../../components/settings-kit/types";

export type SettingsPageId =
  | "general"
  | "appearance"
  | "usage"
  | "plugins"
  | "snapshots"
  | "browser"
  | "worktree"
  | "hooks"
  | "models"
  | "session"
  | "cloud"
  | "trajectory"
  | "mobile"
  | "labs"
  | "diagnostics";

export type SettingsNavGroupId = "personal" | "integrations" | "coding" | "labs" | "system";

export const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  id: SettingsNavGroupId;
  pages: readonly SettingsPageId[];
}> = [
  { id: "personal", pages: ["general", "appearance", "usage"] },
  { id: "integrations", pages: ["plugins", "snapshots", "browser"] },
  {
    id: "coding",
    pages: ["worktree", "hooks", "models", "session", "cloud", "trajectory", "mobile"],
  },
  { id: "labs", pages: ["labs"] },
  { id: "system", pages: ["diagnostics"] },
] as const;

export const NATIVE_SETTINGS_PAGE_IDS: readonly SettingsPageId[] = [
  "general",
  "appearance",
  "usage",
  "plugins",
  "snapshots",
  "browser",
  "worktree",
  "hooks",
  "models",
  "session",
  "cloud",
  "trajectory",
  "mobile",
  "labs",
  "diagnostics",
] as const;

export interface SettingsCopy {
  windowTitle: string;
  searchPlaceholder: string;
  readOnlyTitle: string;
  readOnlyBody: string;
  olderHostNotice: string;
  olderHostRestart: string;
  unknownPendingTitle: string;
  unknownPendingBody: string;
  unknownStillPending: string;
  unknownConfirmed: string;
  unknownRejected: string;
  unknownAbandon: string;
  unknownAbandonHint: string;
  checkStatus: string;
  checkingStatus: string;
  save: string;
  saved: string;
  discard: string;
  cancel: string;
  confirm: string;
  delete: string;
  edit: string;
  add: string;
  reset: string;
  refresh: string;
  loading: string;
  chooseFolder: string;
  enabled: string;
  disabled: string;
  unavailable: string;
  nativeUnavailableLabel: string;
  nativeUnavailable: string;
  localBridgeUnavailable: string;
  emptyList: string;
  noProjects: string;
  projectLabel: string;
  navGroups: Record<SettingsNavGroupId, string>;
  nav: Record<SettingsPageId, string>;
  subtitles: Record<SettingsPageId, string>;
  general: {
    localeGroup: string;
    localeTitle: string;
    localeDesc: string;
    workspaceGroup: string;
    taskFolderTitle: string;
    taskFolderDesc: string;
    taskFolderPlaceholder: string;
    taskFolderConfigured: string;
    taskFolderDefault: string;
    fileOpenTitle: string;
    fileOpenDesc: string;
    networkGroup: string;
    proxyModeTitle: string;
    proxyModeDesc: string;
    proxySystem: string;
    proxyCustom: string;
    proxyDirectUnsupported: string;
    proxyUrlTitle: string;
    proxyNoProxyTitle: string;
    proxyCaCertTitle: string;
    networkDegradedTitle: string;
    retryNetwork: string;
    powerGroup: string;
    preventSleepTitle: string;
    preventSleepDesc: string;
    busyEnterTitle: string;
    busyEnterDesc: string;
    queueOption: string;
    steerOption: string;
    hardwareAccelTitle: string;
    hardwareAccelDesc: string;
    editorGroup: string;
    sendShortcutTitle: string;
    sendShortcutDesc: string;
    sendEnter: string;
    sendModifier: string;
    nextPromptTitle: string;
    nextPromptDesc: string;
    terminalLocationTitle: string;
    terminalLocationRight: string;
    terminalLocationBottom: string;
    bottomPanelTitle: string;
    bottomPanelDesc: string;
    shortcutsGroup: string;
    pinSummaryTitle: string;
    threadFindTitle: string;
    recordShortcut: string;
    applyShortcut: string;
    terminalGroup: string;
    inheritTerminalTitle: string;
    inheritTerminalDesc: string;
    terminalFontTitle: string;
    terminalFontDesc: string;
    terminalFontPlaceholder: string;
    notificationsGroup: string;
    turnNotifications: string;
    notificationSound: string;
    permissionNotifications: string;
    questionNotifications: string;
    taskNotifications: string;
    systemNotificationStatus: string;
    appGroup: string;
    loginItemTitle: string;
    loginItemDesc: string;
    betaUpdatesTitle: string;
    betaUpdatesDesc: string;
    menuBarTitle: string;
    hostUpdateTitle: string;
    openDiagnostics: string;
  };
  appearance: {
    themeGroup: string;
    themeTitle: string;
    themeDesc: string;
    themeSystem: string;
    themeLight: string;
    themeDark: string;
    fontGroup: string;
    fontSizeTitle: string;
    fontSizeDesc: string;
    readingGroup: string;
    contentSizeTitle: string;
    codeSizeTitle: string;
    lineNumbersTitle: string;
    wrapLinesTitle: string;
    reducedMotionTitle: string;
    pointerCursorTitle: string;
    fontSmoothingTitle: string;
    diffMarkersTitle: string;
    diffMarkersColor: string;
    diffMarkersSigns: string;
    modeProfileGroup: string;
    editingLight: string;
    editingDark: string;
    uiFontTitle: string;
    contentFontTitle: string;
    codeFontTitle: string;
    codeThemeTitle: string;
    paletteGroup: string;
    backgroundTitle: string;
    foregroundTitle: string;
    accentTitle: string;
    contrastTitle: string;
    translucentSidebarTitle: string;
    contrastRatioLabel: string;
    contrastLowWarning: string;
    diffPreviewGroup: string;
    sharingGroup: string;
    exportTheme: string;
    importTheme: string;
    importPlaceholder: string;
    resetTheme: string;
  };
  models: {
    defaultGroup: string;
    defaultModelTitle: string;
    defaultModelDesc: string;
    setDefault: string;
    setDefaultApply: string;
    pendingApply: string;
    saveOnly: string;
    applyHint: string;
    saveToTest: string;
    storedKey: string;
    customName: string;
    customGroup: string;
    apiGroup: string;
    modelCount: (count: number) => string;
    selectAll: string;
    clear: string;
    noMatches: string;
    noModels: string;
    projectCheckTitle: string;
    projectCheckFailed: string;
    preservedSelection: string;
    providersGroup: string;
    providerMeta: (protocol: string, count: number) => string;
  };
  worktree: {
    defaultsGroup: string;
    rootTitle: string;
    rootDesc: string;
    rootPlaceholder: string;
    branchPrefixTitle: string;
    branchPrefixDesc: string;
    fetchTitle: string;
    fetchDesc: string;
    autoCleanupTitle: string;
    autoCleanupDesc: string;
    keepCountTitle: string;
    keepCountDesc: string;
    listGroup: string;
    deleteWorktreeTitle: string;
    deleteWorktreeBody: string;
    deleteBlockedTitle: string;
    environmentsGroup: string;
    addEnvironment: string;
    editEnvironment: string;
    deleteEnvironmentTitle: string;
    envName: string;
    envId: string;
    setupDefault: string;
    setupMacos: string;
    setupLinux: string;
    cleanupDefault: string;
    actionsTitle: string;
    addAction: string;
    addProjectGroup: string;
    addProjectTitle: string;
    addProjectPlaceholder: string;
    addProjectAction: string;
  };
  browser: {
    runtimeGroup: string;
    runtimePhase: string;
    runtimeVersion: string;
    runtimeProgress: string;
    installRuntime: string;
    importArchive: string;
    cancelInstall: string;
    pruneRuntime: string;
    mirrorPlaceholder: string;
    archivePlaceholder: string;
    descriptorPlaceholder: string;
    recoveryAction: (action: string) => string;
    effectiveMode: string;
    configuredMode: string;
    configuredInvalid: string;
    restartRequired: string;
    profileGroup: string;
    profileStatus: string;
    loadProfile: string;
    clearCache: string;
    clearAll: string;
    clearAllConfirmTitle: string;
    clearAllConfirmBody: string;
    prefetchTitle: string;
    prefetchDesc: string;
    linksGroup: string;
    webLinksTitle: string;
    localLinksTitle: string;
    localLinksDesc: string;
    inAppOption: string;
    defaultBrowserOption: string;
    fullUrlTitle: string;
    fullUrlDesc: string;
  };
  session: {
    groupTitle: string;
    targetTitle: string;
    noTarget: string;
    modelTitle: string;
    permissionTitle: string;
    permissionDesc: string;
    readOnlyModeTitle: string;
    readOnlyModeDesc: string;
    maxRoundsTitle: string;
    maxRoundsDesc: string;
    appendInstructionsTitle: string;
    appendInstructionsDesc: string;
    skillsModeTitle: string;
    skillsAllProfile: string;
    skillsCustom: string;
    temperatureTitle: string;
    maxOutputTokensTitle: string;
    restoreDefaults: string;
    localDraftBadge: string;
    conflictTitle: string;
    conflictBody: string;
    reloadKeepDraft: string;
    forceResubmit: string;
    adoptLatest: string;
    inspectUnavailable: string;
    liveEditableHint: string;
    inspectReadOnlyHint: string;
    permAsk: string;
    permAutoReview: string;
    permFullAccess: string;
  };
  plugins: {
    pluginsGroup: string;
    installed: string;
    mcpGroup: string;
    connectBundle: string;
    discovery: string;
    allowed: string;
    mcpHint: (status: string) => string;
    skillsGroup: string;
    sectionUnavailable: string;
    versionPrefix: string;
    readOnlyHint: string;
  };
  usage: {
    summaryGroup: string;
    activeTime: string;
    totalTokens: string;
    activeDays: string;
    streak: string;
    syncNow: string;
    calendarGroup: string;
    today: string;
    vsYesterday: string;
    skillCalls: string;
    previousDay: string;
    nextDay: string;
    syncing: string;
    skillsGroup: string;
    searchPlaceholder: string;
    noDayActivity: string;
  };
  hooks: {
    listGroup: string;
    limitLabel: (count: number) => string;
    limitReached: string;
    addHook: string;
    editHook: string;
    moveUp: string;
    moveDown: string;
    nameLabel: string;
    eventLabel: string;
    matcherLabel: string;
    argvLabel: string;
    timeoutLabel: string;
    eventPre: string;
    eventPost: string;
    eventFailure: string;
    draftNotice: string;
    conflictNotice: string;
    relaunchTitle: string;
    relaunchAction: string;
    projectsGroup: string;
  };
  cloud: {
    connectionGroup: string;
    baseUrlTitle: string;
    baseUrlDesc: string;
    tokenTitle: string;
    tokenDesc: string;
    tokenConfigured: string;
    tokenNotConfigured: string;
    urlChangedHint: string;
  };
  trajectory: {
    feedbackGroup: string;
    feedbackTitle: string;
    feedbackDesc: string;
    flywheelGroup: string;
    flywheelTitle: string;
    flywheelDesc: string;
    statusTitle: string;
    queueTitle: string;
    recordsGroup: string;
    retryUpload: string;
    retryRow: string;
    prevPage: string;
    nextPage: string;
    pageInfo: (page: number, pages: number, total: number) => string;
  };
  mobile: {
    connectionGroup: string;
    gatewayStatus: string;
    directMode: string;
    pairingGroup: string;
    startPair: string;
    cancelPair: string;
    inviteTitle: string;
    inviteTransientNote: string;
    expiresIn: (sec: number) => string;
    devicesGroup: string;
    approve: string;
    revoke: string;
    localGatewayGroup: string;
    acquireLease: string;
    leaseTransientNote: string;
    botsGroup: string;
    botsGatewayUrl: string;
    botsReconnect: string;
    botsLogout: string;
  };
  labs: {
    featuresGroup: string;
    botsTitle: string;
    botsDesc: string;
    resetDefaults: string;
  };
  diagnostics: {
    serviceGroup: string;
    connectionStatus: string;
    healthStatus: string;
    exportGroup: string;
    exportAction: string;
    reclaimGroup: string;
    drainStep: string;
    gcStep: string;
    drainFirstHint: string;
    drainConfirmTitle: string;
    drainConfirmBody: string;
    gcConfirmTitle: string;
    gcConfirmBody: string;
    pluginsGroup: string;
    doctorAction: string;
  };
  snapshots: {
    generalGroup: string;
    enableTitle: string;
    enableDesc: string;
    includeAccessibilityTitle: string;
    flashTitle: string;
    animationsTitle: string;
    shortcutGroup: string;
    shortcutPresetTitle: string;
    registerShortcut: string;
    permissionsGroup: string;
    screenRecordingTitle: string;
    accessibilityTitle: string;
    checkPermission: string;
    soundGroup: string;
    playSoundTitle: string;
    soundChoiceTitle: string;
    previewSound: string;
  };
}

const EN_COPY: SettingsCopy = {
  windowTitle: "AReaL Settings",
  searchPlaceholder: "Filter settings…",
  readOnlyTitle: "Read-only session",
  readOnlyBody:
    "Connected Host permissions are observe-only. Settings can be inspected, and write controls remain disabled.",
  olderHostNotice: "This Host is older. Some controls are read-only.",
  olderHostRestart: "Restart the latest Host when idle to resume editing.",
  unknownPendingTitle: "Previous change unconfirmed",
  unknownPendingBody:
    "The connection did not confirm the last write. Verify the original receipt before making another change.",
  unknownStillPending: "Still awaiting confirmation from Host. Control remains locked.",
  unknownConfirmed: "Original change confirmed by Host.",
  unknownRejected: "Original change was rejected by Host.",
  unknownAbandon: "Abandon lock",
  unknownAbandonHint:
    "Only abandon after manually confirming the change did not take effect. Never auto-replayed.",
  checkStatus: "Check status",
  checkingStatus: "Checking…",
  save: "Save",
  saved: "Saved",
  discard: "Discard",
  cancel: "Cancel",
  confirm: "Confirm",
  delete: "Delete",
  edit: "Edit",
  add: "Add",
  reset: "Reset",
  refresh: "Refresh",
  loading: "Loading…",
  chooseFolder: "Choose…",
  enabled: "Enabled",
  disabled: "Disabled",
  unavailable: "Unavailable",
  nativeUnavailableLabel: "Not supported",
  nativeUnavailable: "This version of the app does not support this action.",
  localBridgeUnavailable: "Local gateway management is unavailable in this app.",
  emptyList: "Nothing configured yet.",
  noProjects: "No projects connected.",
  projectLabel: "Project",
  navGroups: {
    personal: "Personal",
    integrations: "Integrations",
    coding: "Coding",
    labs: "Labs",
    system: "System",
  },
  nav: {
    general: "General",
    appearance: "Appearance",
    usage: "Usage",
    plugins: "Plugins",
    snapshots: "SnapShots",
    browser: "Browser",
    worktree: "Worktrees",
    hooks: "Hooks",
    models: "Models",
    session: "Session configuration",
    cloud: "Cloud",
    trajectory: "Data sharing",
    mobile: "Mobile connection",
    labs: "Labs",
    diagnostics: "Advanced diagnostics",
  },
  subtitles: {
    general: "Language, workspace folders, proxy, editor shortcuts, power, and desktop alerts.",
    appearance: "Light/dark independent themes, typography, diff preview, and theme sharing.",
    usage: "Daily trends, totals, and skill rankings.",
    plugins: "Installed plugins, MCP servers, marketplaces, and project skills.",
    snapshots: "Screen capture shortcut, macOS permissions, visual effects, and sound cues.",
    browser: "Built-in Chromium runtime lifecycle, profile data cleanup, and link routing.",
    worktree: "Worktree defaults, retention count, deletion safety, and multi-platform environments.",
    hooks: "Run ordered tool event commands before or after tool execution. Restart to apply.",
    models: "Default model selection, provider configuration, and subscription catalog.",
    session: "Model parameters, read-only lock, skill subset, local drafts, and conflict recovery.",
    cloud: "Remote Cloud endpoint and masked token configuration.",
    trajectory: "User feedback preference, data flywheel controls, and upload history.",
    mobile: "Remote desktop pairing, device approvals, local gateway, and Bots integration.",
    labs: "Experimental feature switches and early capabilities.",
    diagnostics: "Live background service health, diagnostic bundles, recovery, and space reclamation.",
  },
  general: {
    localeGroup: "Language",
    localeTitle: "Display language",
    localeDesc: "Changes the language in conversations, tasks, and settings.",
    workspaceGroup: "Workspace & Files",
    taskFolderTitle: "Folder for tasks outside projects",
    taskFolderDesc: "Used when creating standalone scheduled tasks without a linked repository.",
    taskFolderPlaceholder: "Using Host default folder",
    taskFolderConfigured: "Configured",
    taskFolderDefault: "Default",
    fileOpenTitle: "Default file opener",
    fileOpenDesc: "Application used when opening repository files from AReaL.",
    networkGroup: "Network & Proxy",
    proxyModeTitle: "Proxy mode",
    proxyModeDesc: "Use system proxy (empty) or a custom HTTP/HTTPS proxy. Direct mode is rejected by Host.",
    proxySystem: "System",
    proxyCustom: "Custom",
    proxyDirectUnsupported: "Direct mode is not supported by Host; system proxy is used when empty.",
    proxyUrlTitle: "Custom proxy URL",
    proxyNoProxyTitle: "No-proxy bypass list",
    proxyCaCertTitle: "Custom CA certificate path",
    networkDegradedTitle: "Network policy degraded",
    retryNetwork: "Retry network policy",
    powerGroup: "Power & Performance",
    preventSleepTitle: "Prevent system sleep while running",
    preventSleepDesc: "Keep this Mac awake while active turns or scheduled tasks run.",
    busyEnterTitle: "Follow-up behavior while running",
    busyEnterDesc: "Choose whether pressing Enter queues or steers an active turn.",
    queueOption: "Queue",
    steerOption: "Steer",
    hardwareAccelTitle: "Hardware acceleration",
    hardwareAccelDesc: "Use GPU acceleration when available.",
    editorGroup: "Editor & Workspace Preferences",
    sendShortcutTitle: "Send message shortcut",
    sendShortcutDesc: "Choose Enter or Cmd+Enter to send messages.",
    sendEnter: "Enter",
    sendModifier: "Cmd+Enter",
    nextPromptTitle: "Next-prompt suggestions",
    nextPromptDesc: "Show suggested follow-up prompts after assistant replies.",
    terminalLocationTitle: "Embedded terminal position",
    terminalLocationRight: "Right",
    terminalLocationBottom: "Bottom",
    bottomPanelTitle: "Show bottom panel toggle",
    bottomPanelDesc: "Display quick toggle button for the bottom panel in the workspace.",
    shortcutsGroup: "Workspace Shortcuts",
    pinSummaryTitle: "Pin summary shortcut",
    threadFindTitle: "Find in thread shortcut",
    recordShortcut: "Record",
    applyShortcut: "Apply",
    terminalGroup: "Terminal",
    inheritTerminalTitle: "Inherit system shell profile",
    inheritTerminalDesc: "Load login shell PATH and environment when opening terminals.",
    terminalFontTitle: "Terminal font family",
    terminalFontDesc: "Monospace font family used by the embedded terminal pane.",
    terminalFontPlaceholder: "SF Mono, Menlo, monospace",
    notificationsGroup: "Notifications",
    turnNotifications: "Notify when a turn completes",
    notificationSound: "Play notification sound",
    permissionNotifications: "Notify on permission requests",
    questionNotifications: "Notify on follow-up questions",
    taskNotifications: "Notify on scheduled task runs",
    systemNotificationStatus: "macOS notification status",
    appGroup: "Startup, Updates & Diagnostics",
    loginItemTitle: "Launch at login",
    loginItemDesc: "Start AReaL automatically when signing into macOS.",
    betaUpdatesTitle: "Beta update channel",
    betaUpdatesDesc: "Opt in to preview Host builds when available.",
    menuBarTitle: "Show in menu bar",
    hostUpdateTitle: "Host service updates",
    openDiagnostics: "Open Service Status",
  },
  appearance: {
    themeGroup: "Theme Mode",
    themeTitle: "Color theme",
    themeDesc: "Applies immediately to both the Settings window and the main workspace window.",
    themeSystem: "System",
    themeLight: "Light",
    themeDark: "Dark",
    fontGroup: "Interface Scale",
    fontSizeTitle: "Interface text size",
    fontSizeDesc: "Base reading text size in points (12–18 pt).",
    readingGroup: "Reading & Code Display",
    contentSizeTitle: "Content font size (12–24 pt)",
    codeSizeTitle: "Code font size (10–24 px)",
    lineNumbersTitle: "Show line numbers in code & diffs",
    wrapLinesTitle: "Wrap long lines",
    reducedMotionTitle: "Reduced motion",
    pointerCursorTitle: "Pointer cursor on interactive controls",
    fontSmoothingTitle: "Subpixel font smoothing",
    diffMarkersTitle: "Diff markers",
    diffMarkersColor: "Color tint",
    diffMarkersSigns: "Explicit +/- signs",
    modeProfileGroup: "Independent Light / Dark Profile",
    editingLight: "Light Theme",
    editingDark: "Dark Theme",
    uiFontTitle: "UI font family",
    contentFontTitle: "Content font family",
    codeFontTitle: "Code font family",
    codeThemeTitle: "Code syntax theme",
    paletteGroup: "Custom Palette & Contrast",
    backgroundTitle: "Background color",
    foregroundTitle: "Foreground color",
    accentTitle: "Accent color",
    contrastTitle: "Contrast level (0–100)",
    translucentSidebarTitle: "Translucent macOS sidebar",
    contrastRatioLabel: "WCAG contrast ratio",
    contrastLowWarning: "Contrast ratio is below 4.5:1. Text readability may be impaired.",
    diffPreviewGroup: "Diff Preview",
    sharingGroup: "Theme Sharing (areal-theme-v1)",
    exportTheme: "Export theme string",
    importTheme: "Import theme",
    importPlaceholder: "Paste areal-theme-v1:{...}",
    resetTheme: "Reset variant defaults",
  },
  models: {
    defaultGroup: "Default Model",
    defaultModelTitle: "Active default model",
    defaultModelDesc: "Used for new conversations unless overridden per thread or task.",
    setDefault: "Set default",
    setDefaultApply: "Set & apply",
    pendingApply: "Pending apply",
    saveOnly: "Save only",
    applyHint: "Save only keeps changes for later. Apply updates connected projects now.",
    saveToTest: "Save changes to test",
    storedKey: "Key saved in Host vault",
    customName: "Custom OpenAI-Compatible",
    customGroup: "Custom endpoint",
    apiGroup: "API presets",
    modelCount: count => count === 1 ? "1 model" : count + " models",
    selectAll: "Select all",
    clear: "Clear",
    noMatches: "No matching models.",
    noModels: "No enabled models available.",
    projectCheckTitle: "Project model catalog diagnostic",
    projectCheckFailed: "Project model check returned an error; your selected model was kept.",
    preservedSelection: "Current default selection preserved.",
    providersGroup: "Providers",
    providerMeta: (protocol, count) =>
      `${protocol || "provider"} · ${count} ${count === 1 ? "model" : "models"}`,
  },
  worktree: {
    defaultsGroup: "Worktree Defaults · All projects in this source",
    rootTitle: "Default worktree root",
    rootDesc: "Base directory where new isolated git worktrees are created.",
    rootPlaceholder: "Host default worktree directory",
    branchPrefixTitle: "Branch prefix",
    branchPrefixDesc: "Prefix applied to automatically created worktree branches.",
    fetchTitle: "Fetch before creating worktree",
    fetchDesc: "Run git fetch to refresh remote refs before branching.",
    autoCleanupTitle: "Automatic cleanup",
    autoCleanupDesc: "Prune older inactive worktrees according to retention policy.",
    keepCountTitle: "Retention count (1–1000)",
    keepCountDesc: "Maximum inactive worktrees retained before automatic cleanup.",
    listGroup: "Active Worktrees",
    deleteWorktreeTitle: "Delete worktree?",
    deleteWorktreeBody:
      "This removes the selected git worktree from disk. Uncommitted changes or active turns may block deletion.",
    deleteBlockedTitle: "Worktree deletion blocked",
    environmentsGroup: "Project Environments",
    addEnvironment: "Add Environment",
    editEnvironment: "Edit Environment",
    deleteEnvironmentTitle: "Delete environment?",
    envName: "Environment name",
    envId: "Environment ID",
    setupDefault: "Setup script (default)",
    setupMacos: "Setup script (macOS)",
    setupLinux: "Setup script (Linux)",
    cleanupDefault: "Cleanup script (default)",
    actionsTitle: "Custom actions",
    addAction: "Add action",
    addProjectGroup: "Add Repository Project",
    addProjectTitle: "Repository root path",
    addProjectPlaceholder: "/path/to/repository",
    addProjectAction: "Add project",
  },
  browser: {
    runtimeGroup: "Browser Runtime & Provider",
    runtimePhase: "Runtime status",
    runtimeVersion: "Chromium version",
    runtimeProgress: "Download progress",
    installRuntime: "Install runtime",
    importArchive: "Import archive",
    cancelInstall: "Cancel install",
    pruneRuntime: "Prune unused",
    mirrorPlaceholder: "Optional mirror URL (https://...)",
    archivePlaceholder: "Archive path (/path/to/runtime.dmg)",
    descriptorPlaceholder: "Descriptor path (/path/to/descriptor.json)",
    recoveryAction: (action) => `Recovery action: ${action}`,
    effectiveMode: "Effective provider mode",
    configuredMode: "Configured mode",
    configuredInvalid: "Invalid config",
    restartRequired: "Host restart required to apply pending browser provider change.",
    profileGroup: "Browser Profile & Data",
    profileStatus: "Active profile status",
    loadProfile: "Check profile",
    clearCache: "Clear cache",
    clearAll: "Clear all data",
    clearAllConfirmTitle: "Clear all browser profile data?",
    clearAllConfirmBody:
      "Cookies, local storage, and cached sessions for this project profile will be permanently cleared.",
    prefetchTitle: "Prefetch browser pages",
    prefetchDesc: "Preload embedded browser resources for faster opening.",
    linksGroup: "Link Routing",
    webLinksTitle: "Open web links in",
    localLinksTitle: "Open local URLs in",
    localLinksDesc: "Applies to localhost and 127.0.0.1 development servers.",
    inAppOption: "In-app browser",
    defaultBrowserOption: "Default browser",
    fullUrlTitle: "Show full URL in address bar",
    fullUrlDesc: "Display path, query string, and fragment alongside the host.",
  },
  session: {
    groupTitle: "Session Configuration",
    targetTitle: "Conversation",
    noTarget: "No conversations available to inspect.",
    modelTitle: "Configured model",
    permissionTitle: "Permission mode",
    permissionDesc: "Controls approval prompts for tool execution in this conversation.",
    readOnlyModeTitle: "Read-only workspace mode",
    readOnlyModeDesc: "Prevent file writes and mutating shell commands in this conversation.",
    maxRoundsTitle: "Max model rounds (1–1024)",
    maxRoundsDesc: "Upper bound on consecutive model tool rounds per turn.",
    appendInstructionsTitle: "Append instructions",
    appendInstructionsDesc: "Additional system guidance appended for subsequent turns.",
    skillsModeTitle: "Active skills",
    skillsAllProfile: "All profile skills",
    skillsCustom: "Custom selection",
    temperatureTitle: "Temperature (0–2)",
    maxOutputTokensTitle: "Max output tokens",
    restoreDefaults: "Restore defaults",
    localDraftBadge: "Local draft",
    conflictTitle: "Session revision conflict",
    conflictBody:
      "The session changed on Host while you edited locally. Choose how to resolve your draft.",
    reloadKeepDraft: "Reload keeping draft",
    forceResubmit: "Force resubmit",
    adoptLatest: "Adopt latest",
    inspectUnavailable: "Configuration inspection is unavailable for this conversation.",
    liveEditableHint: "Edits affect subsequent turns after Host confirms the configuration.",
    inspectReadOnlyHint: "Read-only snapshot: write controls are disabled.",
    permAsk: "Ask before tools",
    permAutoReview: "Auto-review",
    permFullAccess: "Full access",
  },
  plugins: {
    pluginsGroup: "Plugins",
    installed: "Installed",
    mcpGroup: "MCP Servers",
    connectBundle: "Connect plugin",
    discovery: "Discovered tools not reported",
    allowed: "Allowed tools",
    mcpHint: status => mcpHint(status, false),
    skillsGroup: "Skills",
    sectionUnavailable: "Unavailable for this project",
    versionPrefix: "v",
    readOnlyHint: "Plugin and MCP state is read-only when write permission is not granted.",
  },
  usage: {
    summaryGroup: "Usage Overview",
    activeTime: "Active time",
    totalTokens: "Total tokens",
    activeDays: "Active days",
    streak: "Streak / best",
    syncNow: "Sync now",
    calendarGroup: "Daily activity",
    today: "Today",
    vsYesterday: "vs yesterday",
    skillCalls: "Skill calls",
    previousDay: "Previous day",
    nextDay: "Next day",
    syncing: "Syncing…",
    skillsGroup: "Skills Ranking",
    searchPlaceholder: "Search skills…",
    noDayActivity: "No recorded activity on this day.",
  },
  hooks: {
    listGroup: "Tool Hooks",
    limitLabel: (count) => `${count} / 64 hooks`,
    limitReached: "Maximum 64 hooks reached. Remove a hook before adding another.",
    addHook: "Add hook",
    editHook: "Edit hook",
    moveUp: "Up",
    moveDown: "Down",
    nameLabel: "Hook name",
    eventLabel: "Trigger event",
    matcherLabel: "Tool matcher (* or tool name)",
    argvLabel: "Command argv (JSON array)",
    timeoutLabel: "Timeout (ms)",
    eventPre: "Before tool execution",
    eventPost: "After tool success",
    eventFailure: "After tool failure",
    draftNotice: "You have unsaved hook changes stored locally.",
    conflictNotice: "Hooks file changed on disk since your draft began. Discard to reload latest.",
    relaunchTitle: "Apply hook changes",
    relaunchAction: "Restart backend",
    projectsGroup: "Connected Projects",
  },
  cloud: {
    connectionGroup: "Cloud Connection",
    baseUrlTitle: "Base URL",
    baseUrlDesc: "Endpoint URL (https:// or wss://) without query string or fragment.",
    tokenTitle: "Access token",
    tokenDesc: "Stored securely on Host. Raw tokens are never read back into UI state.",
    tokenConfigured: "Configured",
    tokenNotConfigured: "Not configured",
    urlChangedHint: "Endpoint address changed: enter a new token to save.",
  },
  trajectory: {
    feedbackGroup: "User Feedback",
    feedbackTitle: "Share thumbs feedback",
    feedbackDesc: "Allow sending optional user feedback ratings.",
    flywheelGroup: "Data Flywheel",
    flywheelTitle: "Capture & upload trajectories",
    flywheelDesc: "Record completed interaction trajectories to the configured endpoint.",
    statusTitle: "Capture & upload state",
    queueTitle: "Spool queue",
    recordsGroup: "Trajectory Records",
    retryUpload: "Retry uploads",
    retryRow: "Retry",
    prevPage: "Previous",
    nextPage: "Next",
    pageInfo: (page, pages, total) => `Page ${page} / ${pages} (${total} records)`,
  },
  mobile: {
    connectionGroup: "Remote Access",
    gatewayStatus: "Remote gateway",
    directMode: "Direct LAN access",
    pairingGroup: "Pair New Device",
    startPair: "Generate invite",
    cancelPair: "Cancel invite",
    inviteTitle: "Transient pairing invitation",
    inviteTransientNote: "Displayed in memory only; never written to disk or snapshot logs.",
    expiresIn: (sec) => `Expires in ${sec}s`,
    devicesGroup: "Devices & Approvals",
    approve: "Approve",
    revoke: "Revoke",
    localGatewayGroup: "Local Gateway & Endpoint",
    acquireLease: "Acquire lease",
    leaseTransientNote: "Lease token kept transiently in memory only.",
    botsGroup: "Bots Gateway",
    botsGatewayUrl: "Bot gateway URL",
    botsReconnect: "Reconnect stream",
    botsLogout: "Sign out",
  },
  labs: {
    featuresGroup: "Experimental Features",
    botsTitle: "Bots workspace entry",
    botsDesc: "Expose Bots management and stream controls in the desktop shell.",
    resetDefaults: "Reset Labs defaults",
  },
  diagnostics: {
    serviceGroup: "Background Service",
    connectionStatus: "Service status",
    healthStatus: "Host health summary",
    exportGroup: "Diagnostics Bundle",
    exportAction: "Export diagnostics",
    reclaimGroup: "Space Reclamation (Drain → GC)",
    drainStep: "1. Drain server",
    gcStep: "2. Run garbage collection",
    drainFirstHint: "Drain the server first until restart-safe before running GC.",
    drainConfirmTitle: "Drain project server?",
    drainConfirmBody: "Stops accepting new work so storage can be safely compacted.",
    gcConfirmTitle: "Run storage garbage collection?",
    gcConfirmBody: "Deletes unreferenced blobs from the drained project server.",
    pluginsGroup: "Plugin Health & Doctor",
    doctorAction: "Run plugin doctor",
  },
  snapshots: {
    generalGroup: "SnapShots Capture",
    enableTitle: "Enable SnapShots",
    enableDesc: "Capture screen context into conversations via shortcut.",
    includeAccessibilityTitle: "Include accessibility tree context",
    flashTitle: "Screen flash feedback",
    animationsTitle: "Capture animations",
    shortcutGroup: "Capture Shortcut",
    shortcutPresetTitle: "Shortcut trigger",
    registerShortcut: "Register system shortcut",
    permissionsGroup: "macOS Permissions",
    screenRecordingTitle: "Screen Recording permission",
    accessibilityTitle: "Accessibility permission",
    checkPermission: "Check status",
    soundGroup: "Capture Sound",
    playSoundTitle: "Play capture sound",
    soundChoiceTitle: "Sound effect",
    previewSound: "Preview sound",
  },
};

const ZH_COPY: SettingsCopy = {
  windowTitle: "AReaL 设置",
  searchPlaceholder: "筛选设置项…",
  readOnlyTitle: "只读会话",
  readOnlyBody: "当前只能查看设置，无法修改。",
  olderHostNotice: "当前版本较旧，部分功能暂为只读。",
  olderHostRestart: "空闲时更新并重启即可恢复编辑。",
  unknownPendingTitle: "上一笔修改待核对",
  unknownPendingBody: "上次提交未收到服务确认，请先核对原命令回执后再继续修改。",
  unknownStillPending: "上次修改尚未确认，暂时无法继续编辑。",
  unknownConfirmed: "上次修改已生效。",
  unknownRejected: "上次修改已被拒绝，可以继续编辑。",
  unknownAbandon: "放弃锁定",
  unknownAbandonHint: "仅在人工核实未生效后显式放弃锁定，绝不自动重发。",
  checkStatus: "核对状态",
  checkingStatus: "核对中…",
  save: "保存",
  saved: "已保存",
  discard: "放弃更改",
  cancel: "取消",
  confirm: "确认",
  delete: "删除",
  edit: "编辑",
  add: "新增",
  reset: "重置",
  refresh: "刷新",
  loading: "读取中…",
  chooseFolder: "选择目录…",
  enabled: "已启用",
  disabled: "已禁用",
  unavailable: "暂不可用",
  nativeUnavailableLabel: "暂不支持",
  nativeUnavailable: "当前版本暂不支持此操作。",
  localBridgeUnavailable: "当前客户端暂不支持管理本地网关。",
  emptyList: "暂无配置项。",
  noProjects: "暂无已连接项目。",
  projectLabel: "项目",
  navGroups: {
    personal: "个人",
    integrations: "集成",
    coding: "编码",
    labs: "实验室",
    system: "系统",
  },
  nav: {
    general: "常规",
    appearance: "外观",
    usage: "使用情况",
    plugins: "插件",
    snapshots: "SnapShots",
    browser: "浏览器",
    worktree: "工作树",
    hooks: "钩子",
    models: "模型设置",
    session: "会话配置",
    cloud: "云端",
    trajectory: "数据飞轮",
    mobile: "手机连接",
    labs: "Labs",
    diagnostics: "高级诊断",
  },
  subtitles: {
    general: "语言、目录、网络代理、编辑器快捷键、电源防休眠与桌面通知。",
    appearance: "亮暗独立主题、排版字号、差异预览与主题导入导出。",
    usage: "查看每日趋势、用量总计与技能排行。",
    plugins: "已安装插件、MCP 服务、市场源与项目技能。",
    snapshots: "截屏快捷键、macOS 权限状态、动效与提示音。",
    browser: "内置浏览器运行时安装清理、配置文件数据清理与链接打开方式。",
    worktree: "工作树默认值、保留数量、安全删除与多平台环境脚本。",
    hooks: "按顺序在工具执行前后运行命令，保存后需重启后台生效。",
    models: "默认模型配置、模型提供商管理与订阅目录。",
    session: "只读锁、最大轮次、附加指令、技能子集、本地草稿与冲突三选一。",
    cloud: "云端服务地址与掩码令牌配置。",
    trajectory: "用户反馈偏好、数据飞轮开关与上传记录分页管理。",
    mobile: "远端配对邀请、已配对设备审批撤销、本地网关与 Bots 管理。",
    labs: "实验性功能开关与早期特性入口。",
    diagnostics: "后台服务实时状态、诊断包导出、恢复检查、空间回收与插件体检。",
  },
  general: {
    localeGroup: "语言",
    localeTitle: "界面语言",
    localeDesc: "同步切换会话、任务和设置的界面语言。",
    workspaceGroup: "工作区与文件",
    taskFolderTitle: "无项目任务目录",
    taskFolderDesc: "创建不绑定代码仓的独立定时任务时使用的工作目录。",
    taskFolderPlaceholder: "使用默认目录",
    taskFolderConfigured: "已配置",
    taskFolderDefault: "默认",
    fileOpenTitle: "文件默认打开方式",
    fileOpenDesc: "在 AReaL 中打开代码文件时调用的本地应用。",
    networkGroup: "网络与代理",
    proxyModeTitle: "代理模式",
    proxyModeDesc: "仅支持系统代理（空值）与自定义代理；不支持直连模式。",
    proxySystem: "系统代理",
    proxyCustom: "自定义代理",
    proxyDirectUnsupported: "不支持直连模式，留空即使用系统代理。",
    proxyUrlTitle: "自定义代理地址",
    proxyNoProxyTitle: "绕过代理列表（NoProxy）",
    proxyCaCertTitle: "自定义 CA 证书路径",
    networkDegradedTitle: "网络策略降级",
    retryNetwork: "重试网络策略",
    powerGroup: "电源与性能",
    preventSleepTitle: "运行时防止系统休眠",
    preventSleepDesc: "对话或定时任务执行期间保持 Mac 唤醒。",
    busyEnterTitle: "运行中回车追问方式",
    busyEnterDesc: "选择任务进行中发送新消息时是排队还是立即引导。",
    queueOption: "排队等待",
    steerOption: "立即引导",
    hardwareAccelTitle: "硬件加速",
    hardwareAccelDesc: "可用时启用 GPU 渲染加速。",
    editorGroup: "编辑器与工作区偏好",
    sendShortcutTitle: "发送快捷键",
    sendShortcutDesc: "选择回车发送或 Cmd+回车发送。",
    sendEnter: "Enter",
    sendModifier: "Cmd+Enter",
    nextPromptTitle: "下一步提问建议",
    nextPromptDesc: "回复完成后展示建议的后续提问。",
    terminalLocationTitle: "内嵌终端位置",
    terminalLocationRight: "右侧栏",
    terminalLocationBottom: "底栏",
    bottomPanelTitle: "显示底栏开关",
    bottomPanelDesc: "在工作区显示底栏快捷切换按钮。",
    shortcutsGroup: "工作区快捷键",
    pinSummaryTitle: "固定摘要快捷键",
    threadFindTitle: "会话内查找快捷键",
    recordShortcut: "录制",
    applyShortcut: "应用",
    terminalGroup: "终端",
    inheritTerminalTitle: "继承系统 Shell 配置",
    inheritTerminalDesc: "打开终端时加载登录 Shell 的 PATH 与环境变量。",
    terminalFontTitle: "终端字体",
    terminalFontDesc: "内嵌终端面板使用的等宽字体族。",
    terminalFontPlaceholder: "SF Mono, Menlo, monospace",
    notificationsGroup: "桌面通知",
    turnNotifications: "回复完成时通知",
    notificationSound: "播放提示音",
    permissionNotifications: "需要审批权限时通知",
    questionNotifications: "模型提问等待答复时通知",
    taskNotifications: "定时任务运行状态通知",
    systemNotificationStatus: "macOS 通知权限状态",
    appGroup: "启动、更新与诊断",
    loginItemTitle: "登录时自动启动",
    loginItemDesc: "登录 macOS 时自动启动 AReaL。",
    betaUpdatesTitle: "加入测试版更新通道",
    betaUpdatesDesc: "优先获取服务预览版本更新。",
    menuBarTitle: "在菜单栏显示",
    hostUpdateTitle: "服务更新",
    openDiagnostics: "查看服务状态与诊断",
  },
  appearance: {
    themeGroup: "主题模式",
    themeTitle: "配色外观",
    themeDesc: "切换后立即同步更新原生设置窗口与主窗口主题。",
    themeSystem: "跟随系统",
    themeLight: "浅色",
    themeDark: "深色",
    fontGroup: "界面缩放",
    fontSizeTitle: "界面字号",
    fontSizeDesc: "正文基础阅读字号（12–18 pt）。",
    readingGroup: "阅读与代码排版",
    contentSizeTitle: "正文字号（12–24 pt）",
    codeSizeTitle: "代码字号（10–24 px）",
    lineNumbersTitle: "显示代码与差异行号",
    wrapLinesTitle: "长代码行自动换行",
    reducedMotionTitle: "减弱动效",
    pointerCursorTitle: "交互控件显示手型光标",
    fontSmoothingTitle: "字体平滑渲染",
    diffMarkersTitle: "差异标记",
    diffMarkersColor: "颜色高亮",
    diffMarkersSigns: "显式 +/- 符号",
    modeProfileGroup: "亮暗独立主题配置",
    editingLight: "浅色主题",
    editingDark: "深色主题",
    uiFontTitle: "界面字体族",
    contentFontTitle: "正文字体族",
    codeFontTitle: "代码字体族",
    codeThemeTitle: "代码配色方案",
    paletteGroup: "自定义配色与对比度",
    backgroundTitle: "背景色",
    foregroundTitle: "前景色",
    accentTitle: "强调色",
    contrastTitle: "对比度（0–100）",
    translucentSidebarTitle: "macOS 侧栏毛玻璃半透明",
    contrastRatioLabel: "WCAG 对比度",
    contrastLowWarning: "当前前景/背景对比度低于 4.5:1，可能影响阅读清晰度。",
    diffPreviewGroup: "差异效果预览",
    sharingGroup: "主题分享（areal-theme-v1）",
    exportTheme: "导出主题串",
    importTheme: "导入主题",
    importPlaceholder: "粘贴 areal-theme-v1:{...}",
    resetTheme: "恢复当前主题默认",
  },
  models: {
    defaultGroup: "默认模型",
    defaultModelTitle: "当前默认模型",
    defaultModelDesc: "新建会话的默认选择，可在具体会话或任务中单独覆盖。",
    setDefault: "设为默认",
    setDefaultApply: "设为默认并应用",
    pendingApply: "待应用",
    saveOnly: "仅保存",
    applyHint: "仅保存可稍后应用。保存并应用会立即更新已连接的项目。",
    saveToTest: "保存更改后再测试",
    storedKey: "密钥已保存到 Host 凭据库",
    customName: "自定义供应商",
    customGroup: "自定义端点",
    apiGroup: "API 预设",
    modelCount: count => count + " 个模型",
    selectAll: "全选",
    clear: "清空",
    noMatches: "没有匹配的模型。",
    noModels: "暂无可用模型。",
    projectCheckTitle: "项目模型目录诊断",
    projectCheckFailed: "项目模型目录检查失败，已保留当前已选模型，不会静默清空。",
    preservedSelection: "当前默认模型选择已保留。",
    providersGroup: "模型提供商",
    providerMeta: (protocol, count) => `${protocol || "提供商"} · ${count} 个模型`,
  },
  worktree: {
    defaultsGroup: "工作树默认配置（当前来源的所有项目）",
    rootTitle: "默认工作树根目录",
    rootDesc: "新建隔离 Git 工作树时使用的基础目录。",
    rootPlaceholder: "默认工作树目录",
    branchPrefixTitle: "分支前缀",
    branchPrefixDesc: "自动创建工作树分支时添加的前缀。",
    fetchTitle: "创建前自动拉取远端",
    fetchDesc: "建树前先执行 git fetch 更新远端引用。",
    autoCleanupTitle: "自动清理旧工作树",
    autoCleanupDesc: "按保留策略自动清理不再活跃的历史工作树。",
    keepCountTitle: "保留数量（1–1000）",
    keepCountDesc: "自动清理前最多保留的不活跃工作树数量。",
    listGroup: "当前工作树列表",
    deleteWorktreeTitle: "确认删除工作树？",
    deleteWorktreeBody: "将从磁盘移除该工作树。若有未提交改动或进行中的任务会阻止删除。",
    deleteBlockedTitle: "删除工作树被阻止",
    environmentsGroup: "项目环境脚本（Environments）",
    addEnvironment: "新增环境",
    editEnvironment: "编辑环境",
    deleteEnvironmentTitle: "确认删除环境？",
    envName: "环境名称",
    envId: "环境 ID",
    setupDefault: "初始化脚本（默认）",
    setupMacos: "初始化脚本（macOS）",
    setupLinux: "初始化脚本（Linux）",
    cleanupDefault: "清理脚本（默认）",
    actionsTitle: "自定义动作",
    addAction: "新增动作",
    addProjectGroup: "添加代码仓项目",
    addProjectTitle: "项目根目录路径",
    addProjectPlaceholder: "/path/to/repository",
    addProjectAction: "添加项目",
  },
  browser: {
    runtimeGroup: "浏览器运行时与生效模式",
    runtimePhase: "运行时状态",
    runtimeVersion: "Chromium 版本",
    runtimeProgress: "安装进度",
    installRuntime: "安装运行时",
    importArchive: "导入离线归档",
    cancelInstall: "取消安装",
    pruneRuntime: "清理旧版本",
    mirrorPlaceholder: "可选镜像地址（https://...）",
    archivePlaceholder: "归档文件路径（/path/to/runtime.dmg）",
    descriptorPlaceholder: "描述文件路径（/path/to/descriptor.json）",
    recoveryAction: (action) => `建议恢复动作：${action}`,
    effectiveMode: "当前生效模式",
    configuredMode: "配置模式",
    configuredInvalid: "配置无效",
    restartRequired: "新的浏览器配置将在服务重启后生效。",
    profileGroup: "配置文件与缓存数据",
    profileStatus: "配置文件状态",
    loadProfile: "查询配置状态",
    clearCache: "清除缓存",
    clearAll: "清除全部数据",
    clearAllConfirmTitle: "确认清除全部浏览器数据？",
    clearAllConfirmBody: "该项目的 Cookie、本地存储与登录态将被彻底清除。",
    prefetchTitle: "预取浏览器页面",
    prefetchDesc: "提前预热内置浏览器资源以加快打开速度。",
    linksGroup: "链接打开方式",
    webLinksTitle: "普通网页链接",
    localLinksTitle: "本地开发地址",
    localLinksDesc: "适用于 localhost 与 127.0.0.1 本地调试服务。",
    inAppOption: "应用内浏览器",
    defaultBrowserOption: "系统默认浏览器",
    fullUrlTitle: "地址栏显示完整 URL",
    fullUrlDesc: "同时展示路径、查询参数与锚点片段。",
  },
  session: {
    groupTitle: "会话配置",
    targetTitle: "目标会话",
    noTarget: "暂无可查看的会话。",
    modelTitle: "当前模型",
    permissionTitle: "权限审批模式",
    permissionDesc: "控制该会话执行工具时的审批提示级别。",
    readOnlyModeTitle: "只读工作区模式",
    readOnlyModeDesc: "禁止在该会话中写文件或执行修改型命令。",
    maxRoundsTitle: "最大模型轮次（1–1024）",
    maxRoundsDesc: "单次对话允许连续调用工具的最大轮次。",
    appendInstructionsTitle: "附加系统指令",
    appendInstructionsDesc: "附加到后续轮次的系统指令内容。",
    skillsModeTitle: "启用技能范围",
    skillsAllProfile: "全部配置技能",
    skillsCustom: "自定义勾选",
    temperatureTitle: "采样温度（0–2）",
    maxOutputTokensTitle: "最大输出 Token",
    restoreDefaults: "恢复默认",
    localDraftBadge: "本地草稿",
    conflictTitle: "会话配置版本冲突",
    conflictBody: "编辑期间远端会话配置已更新，请选择如何处理当前本地草稿。",
    reloadKeepDraft: "重载并保留草稿",
    forceResubmit: "强制重提",
    adoptLatest: "采用最新",
    inspectUnavailable: "当前无法读取该会话配置。",
    liveEditableHint: "配置保存确认后对后续轮次生效，草稿自动保留在本地。",
    inspectReadOnlyHint: "只读视图：写入控件已禁用。",
    permAsk: "每次询问",
    permAutoReview: "自动审查",
    permFullAccess: "完全访问",
  },
  plugins: {
    pluginsGroup: "插件",
    installed: "已安装",
    mcpGroup: "MCP 服务",
    connectBundle: "连接插件",
    discovery: "暂无已发现的工具数量",
    allowed: "允许的工具",
    mcpHint: status => mcpHint(status, true),
    skillsGroup: "技能",
    sectionUnavailable: "当前项目不可用",
    versionPrefix: "v",
    readOnlyHint: "缺少管理写权限时插件与 MCP 列表以只读方式展示。",
  },
  usage: {
    summaryGroup: "用量总览",
    activeTime: "活跃时长",
    totalTokens: "总 Token 消耗",
    activeDays: "活跃天数",
    streak: "当前 / 最长连续天数",
    syncNow: "立即同步",
    calendarGroup: "每日用量",
    today: "今天",
    vsYesterday: "（较昨日）",
    skillCalls: "技能调用",
    previousDay: "前一天",
    nextDay: "后一天",
    syncing: "同步中…",
    skillsGroup: "技能调用排行",
    searchPlaceholder: "按关键词检索技能…",
    noDayActivity: "当日无活跃记录。",
  },
  hooks: {
    listGroup: "工具 Hooks 列表",
    limitLabel: (count) => `${count} / 64 条`,
    limitReached: "已达 64 条上限，请先删除旧项再新增。",
    addHook: "新增 Hook",
    editHook: "编辑 Hook",
    moveUp: "上移",
    moveDown: "下移",
    nameLabel: "名称",
    eventLabel: "触发时机",
    matcherLabel: "工具匹配（* 或工具名）",
    argvLabel: "命令参数（JSON 数组）",
    timeoutLabel: "超时时间（毫秒）",
    eventPre: "工具执行前",
    eventPost: "工具成功后",
    eventFailure: "工具失败后",
    draftNotice: "当前有未保存的本地 Hook 草稿。",
    conflictNotice: "磁盘上的 Hooks 配置已变化，请放弃本地草稿并重新加载。",
    relaunchTitle: "重启生效",
    relaunchAction: "重启后台服务",
    projectsGroup: "关联项目加载状态",
  },
  cloud: {
    connectionGroup: "云端连接配置",
    baseUrlTitle: "服务地址（Base URL）",
    baseUrlDesc: "填写 https:// 或 wss:// 地址，不含查询参数或锚点。",
    tokenTitle: "访问令牌（Token）",
    tokenDesc: "令牌由服务安全保管，界面仅显示掩码占位，绝不回传明文。",
    tokenConfigured: "已配置",
    tokenNotConfigured: "未配置",
    urlChangedHint: "修改服务地址后必须输入新的访问令牌才能保存。",
  },
  trajectory: {
    feedbackGroup: "用户反馈偏好",
    feedbackTitle: "启用回复反馈评分",
    feedbackDesc: "允许提交对助手回复的赞/踩反馈。",
    flywheelGroup: "数据飞轮",
    flywheelTitle: "采集并上传交互轨迹",
    flywheelDesc: "将已完成的交互轨迹同步至配置的飞轮服务。",
    statusTitle: "捕获与上传状态",
    queueTitle: "本地队列概览",
    recordsGroup: "轨迹上传记录",
    retryUpload: "全部重试",
    retryRow: "重试",
    prevPage: "上一页",
    nextPage: "下一页",
    pageInfo: (page, pages, total) => `第 ${page} / ${pages} 页（共 ${total} 条）`,
  },
  mobile: {
    connectionGroup: "远端连接",
    gatewayStatus: "远端网关状态",
    directMode: "局域网直连",
    pairingGroup: "配对新设备",
    startPair: "生成配对邀请",
    cancelPair: "取消配对",
    inviteTitle: "瞬态配对邀请码",
    inviteTransientNote: "仅在内存中瞬态展示，不写入快照、磁盘或日志。",
    expiresIn: (sec) => `剩余 ${sec} 秒`,
    devicesGroup: "设备与审批",
    approve: "审批通过",
    revoke: "撤销授权",
    localGatewayGroup: "本地网关与端点",
    acquireLease: "申请租约",
    leaseTransientNote: "租约凭证仅瞬态展示在内存中。",
    botsGroup: "Bots 网关管理",
    botsGatewayUrl: "Bot 网关地址",
    botsReconnect: "重连事件流",
    botsLogout: "退出登录",
  },
  labs: {
    featuresGroup: "实验性特性",
    botsTitle: "Bots 功能入口",
    botsDesc: "在桌面端开放 Bots 网关配置与状态管理。",
    resetDefaults: "恢复实验室默认",
  },
  diagnostics: {
    serviceGroup: "后台服务状态",
    connectionStatus: "服务实时状态",
    healthStatus: "服务健康摘要",
    exportGroup: "导出诊断包",
    exportAction: "导出诊断包",
    reclaimGroup: "空间回收（先 Drain 后 GC）",
    drainStep: "1. 排空服务（Drain）",
    gcStep: "2. 垃圾回收（GC）",
    drainFirstHint: "请先执行排空（Drain）并确认安全可重启后，再执行垃圾回收（GC）。",
    drainConfirmTitle: "确认排空项目服务？",
    drainConfirmBody: "停止受理新任务，使存储进入可安全压缩回收状态。",
    gcConfirmTitle: "确认执行存储垃圾回收？",
    gcConfirmBody: "将清理已排空项目服务中未被引用的数据块。",
    pluginsGroup: "插件体检摘要",
    doctorAction: "运行插件体检",
  },
  snapshots: {
    generalGroup: "SnapShots 截屏上下文",
    enableTitle: "启用 SnapShots",
    enableDesc: "通过系统快捷键快速捕获屏幕上下文。",
    includeAccessibilityTitle: "附带辅助功能元素树",
    flashTitle: "截屏闪光反馈",
    animationsTitle: "截屏过渡动效",
    shortcutGroup: "截屏快捷键",
    shortcutPresetTitle: "触发组合键",
    registerShortcut: "注册系统全局热键",
    permissionsGroup: "macOS 系统权限",
    screenRecordingTitle: "屏幕录制权限",
    accessibilityTitle: "辅助功能权限",
    checkPermission: "检查权限",
    soundGroup: "提示音设置",
    playSoundTitle: "截屏时播放提示音",
    soundChoiceTitle: "提示音样式",
    previewSound: "试听提示音",
  },
};

export function settingsCopy(locale: SettingsLocale): SettingsCopy {
  return locale === "zh-CN" ? ZH_COPY : EN_COPY;
}

export function olderHostMessage(locale: SettingsLocale, guidance?: string) {
  const copy = settingsCopy(locale);
  const restart = guidance ? localizedStatus(guidance, locale) : copy.olderHostRestart;
  return copy.olderHostNotice + (locale === "zh-CN" ? "" : " ") + restart;
}

function mcpHint(status: string, zh: boolean) {
  switch (status) {
    case "Connected": return zh ? "连接正常。" : "The server is connected.";
    case "Connecting": return zh ? "正在连接，请稍后刷新。" : "Give the server a moment, then refresh.";
    case "Sign in required": case "Authentication problem":
      return zh ? "检查登录状态与凭据后重新连接。" : "Check sign-in and credentials, then reconnect.";
    case "Disabled": return zh ? "请先启用此服务。" : "Enable the server before connecting.";
    case "Changes not applied": return zh ? "应用更改后刷新。" : "Apply the changes, then refresh.";
    case "Check access policy": return zh ? "请核对项目访问权限。" : "Review project access permissions.";
    case "Tool discovery failed": return zh ? "检查服务的工具列表后重连。" : "Check the server’s tool list, then reconnect.";
    case "Disconnected": return zh ? "连接后即可使用工具。" : "Connect to use this server’s tools.";
    case "Disconnect not confirmed": case "Refresh required": case "Status unavailable":
      return zh ? "请打开项目并刷新状态。" : "Open the project and refresh the status.";
    default: return zh ? "检查服务配置和可用性后重试。" : "Check the server settings and availability, then retry.";
  }
}
