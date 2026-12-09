import { PlatformEnv, certificateSetupBlocked, detectPlatform } from './platform';

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAC_SAFARI =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const LINUX_CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0';

const env = (over: Partial<PlatformEnv>): PlatformEnv => ({
  userAgent: LINUX_CHROME,
  standalone: false,
  maxTouchPoints: 0,
  hasFileSystemAccess: false,
  ...over,
});

describe('detectPlatform', () => {
  it('iPhone Safari in a tab and installed', () => {
    expect(detectPlatform(env({ userAgent: IPHONE, maxTouchPoints: 5 }))).toBe('ios-safari-tab');
    expect(detectPlatform(env({ userAgent: IPHONE, maxTouchPoints: 5, standalone: true }))).toBe('ios-standalone');
  });

  it('iPad reports a Mac user agent but has touch points', () => {
    expect(detectPlatform(env({ userAgent: MAC_SAFARI, maxTouchPoints: 5 }))).toBe('ios-safari-tab');
  });

  it('macOS Safari in a tab and installed', () => {
    expect(detectPlatform(env({ userAgent: MAC_SAFARI }))).toBe('macos-safari-tab');
    expect(detectPlatform(env({ userAgent: MAC_SAFARI, standalone: true }))).toBe('macos-standalone');
  });

  it('Android Chrome, Chromium desktop, Firefox and anything else', () => {
    expect(detectPlatform(env({ userAgent: ANDROID, maxTouchPoints: 5 }))).toBe('android-chrome');
    expect(detectPlatform(env({ userAgent: LINUX_CHROME, hasFileSystemAccess: true }))).toBe('chromium-desktop');
    expect(detectPlatform(env({ userAgent: FIREFOX }))).toBe('firefox');
    expect(detectPlatform(env({ userAgent: 'curl/8.0' }))).toBe('other');
  });

  it('only the Safari tabs block the certificate setup', () => {
    expect(certificateSetupBlocked('ios-safari-tab')).toBe(true);
    expect(certificateSetupBlocked('macos-safari-tab')).toBe(true);
    expect(certificateSetupBlocked('chromium-desktop')).toBe(false);
    expect(certificateSetupBlocked('ios-standalone')).toBe(false);
  });
});
