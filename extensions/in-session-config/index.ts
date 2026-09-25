import type {
  ExtensionAPI,
  ExtensionCommandContext,
  KeybindingsManager,
  PackageSource,
  PathMetadata,
  ResolvedPaths,
  ResolvedResource,
  SettingsManager,
  Theme,
} from "@mariozechner/pi-coding-agent";
import {
  DefaultPackageManager,
  DynamicBorder,
  getAgentDir,
  rawKeyHint,
  SettingsManager as SettingsManagerClass,
} from "@mariozechner/pi-coding-agent";
import {
  Container,
  type Component,
  type Focusable,
  Input,
  matchesKey,
  Spacer,
  truncateToWidth,
  visibleWidth,
} from "@mariozechner/pi-tui";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

type ResourceType = "extensions" | "mcps" | "skills" | "prompts" | "themes";
type ResourceScope = "user" | "project" | "temporary";

type ConfigAction = "close" | "reload";

interface ConfigResult {
  action: ConfigAction;
  dirty: boolean;
}

interface McpItemDetails {
  serverName: string;
  configPath: string;
}

interface ResourceItem {
  path: string;
  enabled: boolean;
  metadata: PathMetadata;
  resourceType: ResourceType;
  displayName: string;
  mcp?: McpItemDetails;
}

interface ResourceSubgroup {
  type: ResourceType;
  label: string;
  items: ResourceItem[];
}

interface ResourceGroup {
  key: string;
  label: string;
  scope: ResourceScope;
  origin: "package" | "top-level";
  source: string;
  subgroups: ResourceSubgroup[];
}

interface McpConfigCandidate {
  path: string;
  metadata: PathMetadata;
}

type McpServerDefinition = Record<string, unknown>;

const CONFIG_DIR_NAME = ".pi";
const DISABLED_MCP_SERVERS_KEY = "disabledMcpServers";

const RESOURCE_TYPE_LABELS: Record<ResourceType, string> = {
  extensions: "Extensions",
  mcps: "MCP Servers",
  skills: "Skills",
  prompts: "Prompts",
  themes: "Themes",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonObject(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;

  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return null;
  }
}

function writeJsonObject(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function getMcpServerMap(raw: Record<string, unknown>, key: string): Record<string, McpServerDefinition> {
  const value = raw[key];
  if (!isRecord(value)) return {};

  const servers: Record<string, McpServerDefinition> = {};
  for (const [name, definition] of Object.entries(value)) {
    if (isRecord(definition)) {
      servers[name] = definition;
    }
  }

  return servers;
}

function setMcpServerMap(raw: Record<string, unknown>, key: string, value: Record<string, McpServerDefinition>): void {
  if (Object.keys(value).length === 0) {
    delete raw[key];
    return;
  }

  raw[key] = value;
}

function getMcpConfigCandidates(cwd: string, agentDir: string): McpConfigCandidate[] {
  const home = homedir();
  const candidates: McpConfigCandidate[] = [
    {
      path: join(home, ".config", "mcp", "mcp.json"),
      metadata: {
        source: "mcp-shared-global",
        scope: "user",
        origin: "top-level",
        baseDir: join(home, ".config", "mcp"),
      },
    },
    {
      path: join(agentDir, "mcp.json"),
      metadata: {
        source: "mcp-pi-global",
        scope: "user",
        origin: "top-level",
        baseDir: agentDir,
      },
    },
    {
      path: join(cwd, ".mcp.json"),
      metadata: {
        source: "mcp-shared-project",
        scope: "project",
        origin: "top-level",
        baseDir: cwd,
      },
    },
    {
      path: join(cwd, CONFIG_DIR_NAME, "mcp.json"),
      metadata: {
        source: "mcp-pi-project",
        scope: "project",
        origin: "top-level",
        baseDir: join(cwd, CONFIG_DIR_NAME),
      },
    },
  ];

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    if (seen.has(candidate.path)) return false;
    seen.add(candidate.path);
    return true;
  });
}

function loadMcpItems(cwd: string, agentDir: string): ResourceItem[] {
  const items: ResourceItem[] = [];

  for (const candidate of getMcpConfigCandidates(cwd, agentDir)) {
    const raw = readJsonObject(candidate.path);
    if (!raw) continue;

    const activeServers = getMcpServerMap(raw, "mcpServers");
    const disabledServers = getMcpServerMap(raw, DISABLED_MCP_SERVERS_KEY);
    const serverNames = Array.from(new Set([...Object.keys(activeServers), ...Object.keys(disabledServers)])).sort((a, b) =>
      a.localeCompare(b),
    );

    for (const serverName of serverNames) {
      items.push({
        path: candidate.path,
        enabled: serverName in activeServers,
        metadata: candidate.metadata,
        resourceType: "mcps",
        displayName: serverName,
        mcp: {
          serverName,
          configPath: candidate.path,
        },
      });
    }
  }

  return items;
}

function getGroupLabel(metadata: PathMetadata): string {
  if (metadata.source === "mcp-pi-global") return "Global MCP config (~/.pi/agent/mcp.json)";
  if (metadata.source === "mcp-shared-global") return "Shared global MCP config (~/.config/mcp/mcp.json)";
  if (metadata.source === "mcp-shared-project") return "Project MCP config (.mcp.json)";
  if (metadata.source === "mcp-pi-project") return "Project MCP config (.pi/mcp.json)";

  if (metadata.origin === "package") {
    return `${metadata.source} (${metadata.scope})`;
  }
  if (metadata.source === "auto") {
    if (metadata.scope === "project") return "Project (.pi/)";
    if (metadata.scope === "user") return "User (~/.pi/agent/)";
    return "Temporary";
  }
  if (metadata.scope === "project") return "Project settings";
  if (metadata.scope === "user") return "User settings";
  return "Temporary settings";
}

function getResolvedDisplayName(path: string, resourceType: Exclude<ResourceType, "mcps">): string {
  const fileName = basename(path);
  const parentFolder = basename(dirname(path));

  if (resourceType === "extensions" && parentFolder !== "extensions") {
    return `${parentFolder}/${fileName}`;
  }
  if (resourceType === "skills" && fileName === "SKILL.md") {
    return parentFolder;
  }
  return fileName;
}

function buildGroups(resolved: ResolvedPaths, mcpItems: ResourceItem[]): ResourceGroup[] {
  const groupMap = new Map<string, ResourceGroup>();

  const addItem = (item: ResourceItem) => {
    const { metadata } = item;
    const groupKey = `${metadata.origin}:${metadata.scope}:${metadata.source}`;

    if (!groupMap.has(groupKey)) {
      groupMap.set(groupKey, {
        key: groupKey,
        label: getGroupLabel(metadata),
        scope: metadata.scope as ResourceScope,
        origin: metadata.origin,
        source: metadata.source,
        subgroups: [],
      });
    }

    const group = groupMap.get(groupKey)!;
    let subgroup = group.subgroups.find((sg) => sg.type === item.resourceType);
    if (!subgroup) {
      subgroup = {
        type: item.resourceType,
        label: RESOURCE_TYPE_LABELS[item.resourceType],
        items: [],
      };
      group.subgroups.push(subgroup);
    }

    subgroup.items.push(item);
  };

  const addResolvedResources = (resources: ResolvedResource[], resourceType: Exclude<ResourceType, "mcps">) => {
    for (const res of resources) {
      addItem({
        path: res.path,
        enabled: res.enabled,
        metadata: res.metadata,
        resourceType,
        displayName: getResolvedDisplayName(res.path, resourceType),
      });
    }
  };

  addResolvedResources(resolved.extensions, "extensions");
  addResolvedResources(resolved.skills, "skills");
  addResolvedResources(resolved.prompts, "prompts");
  addResolvedResources(resolved.themes, "themes");

  for (const item of mcpItems) {
    addItem(item);
  }

  const groups = Array.from(groupMap.values());
  groups.sort((a, b) => {
    if (a.origin !== b.origin) return a.origin === "package" ? -1 : 1;
    if (a.scope !== b.scope) {
      if (a.scope === "user") return -1;
      if (b.scope === "user") return 1;
      if (a.scope === "project") return -1;
      if (b.scope === "project") return 1;
    }
    return a.source.localeCompare(b.source);
  });

  const typeOrder: Record<ResourceType, number> = {
    extensions: 0,
    mcps: 1,
    skills: 2,
    prompts: 3,
    themes: 4,
  };

  for (const group of groups) {
    group.subgroups.sort((a, b) => typeOrder[a.type] - typeOrder[b.type]);
    for (const subgroup of group.subgroups) {
      subgroup.items.sort((a, b) => a.displayName.localeCompare(b.displayName));
    }
  }

  return groups;
}

type FlatEntry =
  | { type: "group"; group: ResourceGroup }
  | { type: "subgroup"; subgroup: ResourceSubgroup }
  | { type: "item"; item: ResourceItem };

class ConfigHeader implements Component {
  constructor(
    private theme: Theme,
    private getDirty: () => boolean,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const titleBase = this.theme.bold("In-Session Resource Config");
    const title = this.getDirty()
      ? `${titleBase} ${this.theme.fg("warning", "• pending reload")}`
      : titleBase;
    const sep = this.theme.fg("muted", " · ");
    const hint = `${rawKeyHint("space", "toggle")}${sep}${rawKeyHint("ctrl+r", "apply")}${sep}${rawKeyHint("esc", "close")}`;
    const spacing = Math.max(1, width - visibleWidth(title) - visibleWidth(hint));

    return [
      truncateToWidth(`${title}${" ".repeat(spacing)}${hint}`, width, ""),
      this.theme.fg("muted", "Like `pi config`, but without leaving the current session."),
    ];
  }
}

class ConfigFooter implements Component {
  constructor(
    private theme: Theme,
    private getSelectedItem: () => ResourceItem | undefined,
    private getDirty: () => boolean,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const lines: string[] = [];
    const selected = this.getSelectedItem();

    if (selected) {
      const status = selected.enabled ? this.theme.fg("success", "enabled") : this.theme.fg("dim", "disabled");
      const meta = `${selected.displayName} • ${RESOURCE_TYPE_LABELS[selected.resourceType]} • ${status}`;
      lines.push(truncateToWidth(meta, width, "..."));
      lines.push(truncateToWidth(this.theme.fg("dim", selected.path), width, "..."));
    } else {
      lines.push(this.theme.fg("muted", "No resource selected"));
    }

    lines.push("");
    lines.push(
      truncateToWidth(
        this.getDirty()
          ? this.theme.fg(
              "warning",
              "Changes are already saved to settings.json / mcp.json. Press Ctrl+R to reload this session.",
            )
          : this.theme.fg("muted", "Toggle resources with Space. Changes save immediately to settings.json / mcp.json."),
        width,
        "...",
      ),
    );

    return lines;
  }
}

class ResourceList implements Component, Focusable {
  private flatItems: FlatEntry[] = [];
  private filteredItems: FlatEntry[] = [];
  private selectedIndex = 0;
  private searchInput = new Input();
  private maxVisible = 15;

  public onClose?: () => void;
  public onReload?: () => void;
  public onToggle?: () => void;

  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor(
    private theme: Theme,
    private keybindings: KeybindingsManager,
    private groups: ResourceGroup[],
    private settingsManager: SettingsManager,
    private cwd: string,
    private agentDir: string,
  ) {
    this.buildFlatList();
    this.filteredItems = [...this.flatItems];
  }

  private buildFlatList(): void {
    this.flatItems = [];
    for (const group of this.groups) {
      this.flatItems.push({ type: "group", group });
      for (const subgroup of group.subgroups) {
        this.flatItems.push({ type: "subgroup", subgroup });
        for (const item of subgroup.items) {
          this.flatItems.push({ type: "item", item });
        }
      }
    }
    this.selectFirstItem();
  }

  private selectFirstItem(): void {
    const firstItemIndex = this.filteredItems.findIndex((entry) => entry.type === "item");
    this.selectedIndex = firstItemIndex >= 0 ? firstItemIndex : 0;
  }

  private findNextItem(fromIndex: number, direction: 1 | -1): number {
    let idx = fromIndex + direction;
    while (idx >= 0 && idx < this.filteredItems.length) {
      if (this.filteredItems[idx]?.type === "item") return idx;
      idx += direction;
    }
    return fromIndex;
  }

  private filterItems(query: string): void {
    if (!query.trim()) {
      this.filteredItems = [...this.flatItems];
      this.selectFirstItem();
      return;
    }

    const lowerQuery = query.toLowerCase();
    const matchingItems = new Set<ResourceItem>();
    const matchingSubgroups = new Set<ResourceSubgroup>();
    const matchingGroups = new Set<ResourceGroup>();

    for (const entry of this.flatItems) {
      if (entry.type !== "item") continue;
      const item = entry.item;
      if (
        item.displayName.toLowerCase().includes(lowerQuery) ||
        item.resourceType.toLowerCase().includes(lowerQuery) ||
        item.path.toLowerCase().includes(lowerQuery)
      ) {
        matchingItems.add(item);
      }
    }

    for (const group of this.groups) {
      for (const subgroup of group.subgroups) {
        for (const item of subgroup.items) {
          if (matchingItems.has(item)) {
            matchingSubgroups.add(subgroup);
            matchingGroups.add(group);
          }
        }
      }
    }

    this.filteredItems = [];
    for (const entry of this.flatItems) {
      if (entry.type === "group" && matchingGroups.has(entry.group)) {
        this.filteredItems.push(entry);
      } else if (entry.type === "subgroup" && matchingSubgroups.has(entry.subgroup)) {
        this.filteredItems.push(entry);
      } else if (entry.type === "item" && matchingItems.has(entry.item)) {
        this.filteredItems.push(entry);
      }
    }

    this.selectFirstItem();
  }

  getSelectedItem(): ResourceItem | undefined {
    const entry = this.filteredItems[this.selectedIndex];
    return entry?.type === "item" ? entry.item : undefined;
  }

  private updateItem(item: ResourceItem, enabled: boolean): void {
    item.enabled = enabled;
    for (const group of this.groups) {
      for (const subgroup of group.subgroups) {
        const found = subgroup.items.find((candidate) => {
          if (candidate.resourceType !== item.resourceType || candidate.path !== item.path) return false;
          if (candidate.resourceType === "mcps" || item.resourceType === "mcps") {
            return candidate.mcp?.serverName === item.mcp?.serverName;
          }
          return true;
        });
        if (found) {
          found.enabled = enabled;
          return;
        }
      }
    }
  }

  invalidate(): void {}

  render(width: number): string[] {
    const lines: string[] = [];

    lines.push(...this.searchInput.render(width));
    lines.push("");

    if (this.filteredItems.length === 0) {
      lines.push(this.theme.fg("muted", "  No resources found"));
      return lines;
    }

    const startIndex = Math.max(
      0,
      Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredItems.length - this.maxVisible),
    );
    const endIndex = Math.min(startIndex + this.maxVisible, this.filteredItems.length);

    for (let i = startIndex; i < endIndex; i++) {
      const entry = this.filteredItems[i]!;
      const isSelected = i === this.selectedIndex;

      if (entry.type === "group") {
        lines.push(truncateToWidth(`  ${this.theme.fg("accent", this.theme.bold(entry.group.label))}`, width, ""));
      } else if (entry.type === "subgroup") {
        lines.push(truncateToWidth(`    ${this.theme.fg("muted", entry.subgroup.label)}`, width, ""));
      } else {
        const cursor = isSelected ? "> " : "  ";
        const checkbox = entry.item.enabled ? this.theme.fg("success", "[x]") : this.theme.fg("dim", "[ ]");
        const label = isSelected ? this.theme.bold(entry.item.displayName) : entry.item.displayName;
        lines.push(truncateToWidth(`${cursor}    ${checkbox} ${label}`, width, "..."));
      }
    }

    if (startIndex > 0 || endIndex < this.filteredItems.length) {
      lines.push(this.theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filteredItems.length})`));
    }

    return lines;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+r")) {
      this.onReload?.();
      return;
    }

    if (this.keybindings.matches(data, "tui.select.up")) {
      this.selectedIndex = this.findNextItem(this.selectedIndex, -1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.selectedIndex = this.findNextItem(this.selectedIndex, 1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageUp")) {
      let target = Math.max(0, this.selectedIndex - this.maxVisible);
      while (target < this.filteredItems.length && this.filteredItems[target]?.type !== "item") {
        target++;
      }
      if (target < this.filteredItems.length) this.selectedIndex = target;
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageDown")) {
      let target = Math.min(this.filteredItems.length - 1, this.selectedIndex + this.maxVisible);
      while (target >= 0 && this.filteredItems[target]?.type !== "item") {
        target--;
      }
      if (target >= 0) this.selectedIndex = target;
      return;
    }
    if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) {
      this.onClose?.();
      return;
    }
    if (data === " " || this.keybindings.matches(data, "tui.select.confirm")) {
      const entry = this.filteredItems[this.selectedIndex];
      if (entry?.type === "item") {
        const newEnabled = !entry.item.enabled;
        this.toggleResource(entry.item, newEnabled);
        this.updateItem(entry.item, newEnabled);
        this.onToggle?.();
      }
      return;
    }

    this.searchInput.handleInput(data);
    this.filterItems(this.searchInput.getValue());
  }

  private toggleResource(item: ResourceItem, enabled: boolean): void {
    if (item.resourceType === "mcps") {
      this.toggleMcpResource(item, enabled);
      return;
    }

    if (item.metadata.scope === "temporary") return;
    if (item.metadata.origin === "top-level") {
      this.toggleTopLevelResource(item, enabled);
    } else {
      this.togglePackageResource(item, enabled);
    }
  }

  private toggleMcpResource(item: ResourceItem, enabled: boolean): void {
    if (!item.mcp) return;

    const raw = readJsonObject(item.mcp.configPath) ?? {};
    const activeServers = getMcpServerMap(raw, "mcpServers");
    const disabledServers = getMcpServerMap(raw, DISABLED_MCP_SERVERS_KEY);
    const current = activeServers[item.mcp.serverName] ?? disabledServers[item.mcp.serverName];

    if (!current) return;

    if (enabled) {
      activeServers[item.mcp.serverName] = current;
      delete disabledServers[item.mcp.serverName];
    } else {
      disabledServers[item.mcp.serverName] = current;
      delete activeServers[item.mcp.serverName];
    }

    setMcpServerMap(raw, "mcpServers", activeServers);
    setMcpServerMap(raw, DISABLED_MCP_SERVERS_KEY, disabledServers);
    writeJsonObject(item.mcp.configPath, raw);
  }

  private toggleTopLevelResource(item: ResourceItem, enabled: boolean): void {
    if (item.resourceType === "mcps") return;

    const scope = item.metadata.scope as "user" | "project";
    const settings = scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
    const arrayKey = item.resourceType;
    const current = (settings[arrayKey] ?? []) as string[];

    const pattern = this.getResourcePattern(item);
    const disablePattern = `-${pattern}`;
    const enablePattern = `+${pattern}`;

    const updated = current.filter((value) => {
      const stripped = value.startsWith("!") || value.startsWith("+") || value.startsWith("-") ? value.slice(1) : value;
      return stripped !== pattern;
    });

    updated.push(enabled ? enablePattern : disablePattern);

    if (scope === "project") {
      if (arrayKey === "extensions") this.settingsManager.setProjectExtensionPaths(updated);
      else if (arrayKey === "skills") this.settingsManager.setProjectSkillPaths(updated);
      else if (arrayKey === "prompts") this.settingsManager.setProjectPromptTemplatePaths(updated);
      else this.settingsManager.setProjectThemePaths(updated);
    } else {
      if (arrayKey === "extensions") this.settingsManager.setExtensionPaths(updated);
      else if (arrayKey === "skills") this.settingsManager.setSkillPaths(updated);
      else if (arrayKey === "prompts") this.settingsManager.setPromptTemplatePaths(updated);
      else this.settingsManager.setThemePaths(updated);
    }
  }

  private togglePackageResource(item: ResourceItem, enabled: boolean): void {
    if (item.resourceType === "mcps") return;

    const scope = item.metadata.scope as "user" | "project";
    const settings = scope === "project" ? this.settingsManager.getProjectSettings() : this.settingsManager.getGlobalSettings();
    const packages = [...(settings.packages ?? [])] as PackageSource[];
    const pkgIndex = packages.findIndex((pkg) => (typeof pkg === "string" ? pkg : pkg.source) === item.metadata.source);
    if (pkgIndex === -1) return;

    let pkg = packages[pkgIndex]!;
    if (typeof pkg === "string") {
      pkg = { source: pkg };
      packages[pkgIndex] = pkg;
    }

    const arrayKey = item.resourceType;
    const current = ((pkg as Record<string, unknown>)[arrayKey] ?? []) as string[];
    const pattern = this.getPackageResourcePattern(item);
    const disablePattern = `-${pattern}`;
    const enablePattern = `+${pattern}`;

    const updated = current.filter((value) => {
      const stripped = value.startsWith("!") || value.startsWith("+") || value.startsWith("-") ? value.slice(1) : value;
      return stripped !== pattern;
    });

    updated.push(enabled ? enablePattern : disablePattern);
    (pkg as Record<string, unknown>)[arrayKey] = updated.length > 0 ? updated : undefined;

    const hasFilters = ["extensions", "skills", "prompts", "themes"].some(
      (key) => (pkg as Record<string, unknown>)[key] !== undefined,
    );
    if (!hasFilters) {
      packages[pkgIndex] = (pkg as { source: string }).source;
    }

    if (scope === "project") this.settingsManager.setProjectPackages(packages);
    else this.settingsManager.setPackages(packages);
  }

  private getResourcePattern(item: ResourceItem): string {
    // Pi's override matcher (package-manager.ts matchesAnyExactPattern) compares
    // `-`/`+` patterns as literal strings against absolute resource paths or paths
    // relative to each resource's own discovery root (~/.pi/agent, ~/.agents,
    // .pi/, .agents/). Relative-from-agent-dir paths never match resources
    // discovered from ~/.agents, so always emit the absolute path.
    return item.path;
  }

  private getPackageResourcePattern(item: ResourceItem): string {
    const baseDir = item.metadata.baseDir ?? dirname(item.path);
    return relative(baseDir, item.path);
  }
}

class InSessionConfigComponent extends Container implements Focusable {
  private list: ResourceList;

  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.list.focused = value;
  }

  constructor(
    private theme: Theme,
    keybindings: KeybindingsManager,
    resolvedPaths: ResolvedPaths,
    mcpItems: ResourceItem[],
    settingsManager: SettingsManager,
    cwd: string,
    agentDir: string,
    private getDirty: () => boolean,
    onClose: () => void,
    onReload: () => void,
    onToggle: () => void,
  ) {
    super();

    const groups = buildGroups(resolvedPaths, mcpItems);
    this.list = new ResourceList(theme, keybindings, groups, settingsManager, cwd, agentDir);
    this.list.onClose = onClose;
    this.list.onReload = onReload;
    this.list.onToggle = onToggle;

    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((s: string) => this.theme.fg("accent", s)));
    this.addChild(new Spacer(1));
    this.addChild(new ConfigHeader(theme, getDirty));
    this.addChild(new Spacer(1));
    this.addChild(this.list);
    this.addChild(new Spacer(1));
    this.addChild(new ConfigFooter(theme, () => this.list.getSelectedItem(), getDirty));
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((s: string) => this.theme.fg("accent", s)));
  }

  override invalidate(): void {
    super.invalidate();
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }
}

async function runConfigUi(ctx: ExtensionCommandContext): Promise<ConfigResult | null> {
  const cwd = ctx.cwd;
  const agentDir = getAgentDir();
  const settingsManager = SettingsManagerClass.create(cwd, agentDir);
  const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  const resolvedPaths = await packageManager.resolve();
  const mcpItems = loadMcpItems(cwd, agentDir);

  let dirty = false;

  return ctx.ui.custom<ConfigResult>((tui, theme, keybindings, done) => {
    const component = new InSessionConfigComponent(
      theme,
      keybindings,
      resolvedPaths,
      mcpItems,
      settingsManager,
      cwd,
      agentDir,
      () => dirty,
      () => done({ action: "close", dirty }),
      () => done({ action: "reload", dirty }),
      () => {
        dirty = true;
      },
    );

    const originalHandleInput = component.handleInput.bind(component);
    component.handleInput = (data: string) => {
      originalHandleInput(data);
      tui.requestRender();
    };

    return component;
  });
}

async function openConfigManager(ctx: ExtensionCommandContext): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("/config requires interactive mode", "error");
    return;
  }

  const result = await runConfigUi(ctx);
  if (!result) return;

  if (result.action === "reload") {
    ctx.ui.notify("Reloading resources...", "info");
    await ctx.reload();
    return;
  }

  if (result.dirty) {
    ctx.ui.notify("Changes saved. Run /reload or press Ctrl+R next time to apply them immediately.", "info");
  }
}

export default function inSessionConfigExtension(pi: ExtensionAPI) {
  const register = (name: string, description: string) => {
    pi.registerCommand(name, {
      description,
      handler: async (_args, ctx) => {
        await openConfigManager(ctx);
      },
    });
  };

  register("config", "In-session resource manager (like `pi config`) with MCP server toggles");
  register("resources", "Manage extensions, MCP servers, skills, prompts, and themes in-session");
}
