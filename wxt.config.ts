import { defineConfig } from 'wxt';

// https://wxt.dev/api/config.html
export default defineConfig({
  srcDir: 'src',
  // Visible (non-dot) folder so it shows up in Chrome's "Load unpacked" file picker.
  outDir: 'dist',
  // Use explicit imports everywhere so it's always clear where things come from.
  imports: false,
  manifest: {
    name: 'GazePause',
    description:
      'Pauses YouTube when you look away and rewinds a little when you look back.',
    // offscreen: hidden page that holds the webcam (M1).
    permissions: ['storage', 'offscreen'],
    // Lets the background read YouTube tab URLs and message those tabs (M3).
    host_permissions: ['*://*.youtube.com/*'],
    // Keyboard shortcut to turn GazePause on/off (M5). Changeable at chrome://extensions/shortcuts.
    commands: {
      'toggle-gazepause': {
        suggested_key: { default: 'Alt+Shift+G' },
        description: 'Turn GazePause on or off',
      },
    },
    // MediaPipe runs as WebAssembly, which MV3 only allows with 'wasm-unsafe-eval'.
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
    },
  },
});
