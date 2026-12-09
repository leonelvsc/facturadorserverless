export type PlatformId =
  | 'ios-safari-tab'
  | 'ios-standalone'
  | 'macos-safari-tab'
  | 'macos-standalone'
  | 'android-chrome'
  | 'chromium-desktop'
  | 'firefox'
  | 'other';

export interface PlatformEnv {
  userAgent: string;
  /** Running as an installed app (display-mode standalone, or iOS `navigator.standalone`). */
  standalone: boolean;
  maxTouchPoints: number;
  hasFileSystemAccess: boolean;
}

/** Classifies the browser for the install guide and the backup method (spec §9). Pure: pass `readPlatformEnv()`. */
export function detectPlatform(e: PlatformEnv): PlatformId {
  const ua = e.userAgent;
  // iPadOS 13+ sends a Macintosh user agent; a Mac has no multi-touch screen.
  const iosDevice = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && e.maxTouchPoints > 1);
  // Every iOS browser is WebKit, so the iOS install flow applies to all of them.
  if (iosDevice) return e.standalone ? 'ios-standalone' : 'ios-safari-tab';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Android/.test(ua)) return 'android-chrome';
  const chromium = /Chrome\/|Chromium\/|Edg\//.test(ua);
  if (/Macintosh/.test(ua) && /Safari\//.test(ua) && !chromium) {
    return e.standalone ? 'macos-standalone' : 'macos-safari-tab';
  }
  if (chromium && e.hasFileSystemAccess) return 'chromium-desktop';
  return 'other';
}

export function readPlatformEnv(): PlatformEnv {
  const nav = navigator as Navigator & { standalone?: boolean };
  return {
    userAgent: nav.userAgent,
    standalone: window.matchMedia?.('(display-mode: standalone)').matches === true || nav.standalone === true,
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    hasFileSystemAccess: 'showDirectoryPicker' in window,
  };
}

/** The certificate setup needs persistent storage: Safari tabs evict it after 7 days, so install first. */
export function certificateSetupBlocked(id: PlatformId): boolean {
  return id === 'ios-safari-tab' || id === 'macos-safari-tab';
}

/** Chromium and Safari grant `storage.persist()` without a prompt; Firefox asks, so it needs a button. */
export function persistsSilently(id: PlatformId): boolean {
  return id !== 'firefox';
}
