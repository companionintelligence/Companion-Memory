import { isIosPlatform, isNativePlatform, isTauriPlatform } from '@ci/common';
import type { LucideIcon } from '@ci/shadcn/icons';
import {
  Bot,
  CircleUser,
  Compass,
  Cpu,
  Globe,
  HardDrive,
  Key,
  KeyRound,
  MapPin,
  MessageCircle,
  Palette,
  Plug,
  Lock,
  Shield,
  ShieldCheck,
  Smartphone,
  LockKeyhole,
  Activity,
  RefreshCw,
} from '@ci/shadcn/icons';

export interface SettingsSection {
  readonly id: string;
  readonly label: string;
  readonly icon: LucideIcon;
  /** Bundled Safari Web Extension — only the iOS Memory app contains it. */
  readonly iosOnly?: boolean;
  /** Needs the native iOS/Android shell — the on-device model engine does not exist in a browser. */
  readonly nativeOnly?: boolean;
  /** Only inside Memory Desktop (the Tauri shell): it is about the desktop app itself, which a browser tab doesn't run in. */
  readonly desktopOnly?: boolean;
}

/**
 * Shared settings destinations — desktop dialog nav and the mobile Self
 * settings hub. `about-you` and `account` moved to the bottom of the Self
 * page's Profile tab (`/self`) and are deliberately absent here now — see
 * App.tsx for the redirects that keep old `/settings/about-you` and
 * `/settings/account` links working.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'preferences', label: 'Preferences', icon: Globe },
  { id: 'autonomy', label: 'Autonomy', icon: Shield },
  { id: 'model', label: 'Model', icon: Cpu },
  { id: 'on-device', label: 'On-device model', icon: Smartphone, nativeOnly: true },
  { id: 'app-lock', label: 'App lock', icon: LockKeyhole, nativeOnly: true },
  { id: 'location', label: 'Location', icon: MapPin },
  { id: 'safari', label: 'Safari', icon: Compass, iosOnly: true },
  { id: 'bluebubbles', label: 'BlueBubbles', icon: MessageCircle },
  { id: 'mcp', label: 'MCP servers', icon: Plug },
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'companion-account', label: 'Companion account', icon: CircleUser },
  { id: 'api-keys', label: 'API keys', icon: KeyRound },
  { id: 'oauth', label: 'OAuth credentials', icon: Key },
  { id: 'privacy', label: 'Privacy', icon: Lock },
  { id: 'protocols', label: 'Trust & protocols', icon: ShieldCheck },
  { id: 'data', label: 'Your data', icon: HardDrive },
  { id: 'status', label: 'System status', icon: Activity },
  { id: 'app-updates', label: 'App updates', icon: RefreshCw, desktopOnly: true },
];

export function visibleSettingsSections(): SettingsSection[] {
  return SETTINGS_SECTIONS.filter(
    (section) =>
      (!section.iosOnly || isIosPlatform()) &&
      (!section.nativeOnly || isNativePlatform()) &&
      (!section.desktopOnly || isTauriPlatform()),
  );
}

export function settingsPathToProfile(pathname: string): string {
  const rest = pathname.replace(/^\/settings\/?/, '');

  return rest ? `/self/settings/${rest}` : '/self/settings';
}
