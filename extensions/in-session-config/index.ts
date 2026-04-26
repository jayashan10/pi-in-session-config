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
import { basename, dirname, join, relative } from "node:path";

type ResourceType = "extensions" | "skills" | "prompts" | "themes";
type ResourceScope = "user" | "project" | "temporary";

type ConfigAction = "close" | "reload";

interface ConfigResult {
  action: ConfigAction;
  dirty: boolean;
}

interface ResourceItem {
  path: string;
  enabled: boolean;
  metadata: PathMetadata;
  resourceType: ResourceType;
  displayName: string;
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

const CONFIG_DIR_NAME = ".pi";

const RESOURCE_TYPE_LABELS: Record<ResourceType, string> = {
  extensions: "Extensions",
  skills: "Skills",
  prompts: "Prompts",
  themes: "Themes",
};

function getGroupLabel(metadata: PathMetadata): string {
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

function buildGroups(resolved: ResolvedPaths): ResourceGroup[] {
  const groupMap = new Map<string, ResourceGroup>();

  const addToGroup = (resources: ResolvedResource[], resourceType: ResourceType) => {
    for (const res of resources) {
      const { path, enabled, metadata } = res;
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
      let subgroup = group.subgroups.find((sg) => sg.type === resourceType);
      if (!subgroup) {
        subgroup = {
          type: resourceType,
          label: RESOURCE_TYPE_LABELS[resourceType],
          items: [],
        };
        group.subgroups.push(subgroup);
      }

      const fileName = basename(path);
      const parentFolder = basename(dirname(path));
      let displayName: string;
      if (resourceType === "extensions" && parentFolder !== "extensions") {
        displayName = `${parentFolder}/${fileName}`;
      } else if (resourceType === "skills" && fileName === "SKILL.md") {
        displayName = parentFolder;
      } else {
        displayName = fileName;
      }

      subgroup.items.push({
        path,
        enabled,
        metadata,
        resourceType,
        displayName,
      });
    }
  };

  addToGroup(resolved.extensions, "extensions");
  addToGroup(resolved.skills, "skills");
  addToGroup(resolved.prompts, "prompts");
  addToGroup(resolved.themes, "themes");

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
    skills: 1,
    prompts: 2,
    themes: 3,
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
      const meta = `${selected.displayName} • ${selected.resourceType} • ${status}`;
      lines.push(truncateToWidth(meta, width, "..."));
      lines.push(truncateToWidth(this.theme.fg("dim", selected.path), width, "..."));
    } else {
      lines.push(this.theme.fg("muted", "No resource selected"));
    }

    lines.push("");
    lines.push(
      truncateToWidth(
        this.getDirty()
          ? this.theme.fg("warning", "Changes are already saved to settings.json. Press Ctrl+R to reload this session.")
          : this.theme.fg("muted", "Toggle resources with Space. Changes save immediately to settings.json."),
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
        const found = subgroup.items.find((candidate) => candidate.path === item.path && candidate.resourceType === item.resourceType);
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
    if (item.metadata.scope === "temporary") return;
    if (item.metadata.origin === "top-level") {
      this.toggleTopLevelResource(item, enabled);
    } else {
      this.togglePackageResource(item, enabled);
    }
  }

  private toggleTopLevelResource(item: ResourceItem, enabled: boolean): void {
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

  private getTopLevelBaseDir(scope: "user" | "project"): string {
    return scope === "project" ? join(this.cwd, CONFIG_DIR_NAME) : this.agentDir;
  }

  private getResourcePattern(item: ResourceItem): string {
    const baseDir = this.getTopLevelBaseDir(item.metadata.scope as "user" | "project");
    return relative(baseDir, item.path);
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
    settingsManager: SettingsManager,
    cwd: string,
    agentDir: string,
    private getDirty: () => boolean,
    onClose: () => void,
    onReload: () => void,
    onToggle: () => void,
  ) {
    super();

    const groups = buildGroups(resolvedPaths);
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

  let dirty = false;

  return ctx.ui.custom<ConfigResult>((tui, theme, keybindings, done) => {
    const component = new InSessionConfigComponent(
      theme,
      keybindings,
      resolvedPaths,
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

  register("config", "In-session resource manager (like `pi config`)");
  register("resources", "Manage extensions, skills, prompts, and themes in-session");
}
