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
    permissions: ['storage'],
  },
});
