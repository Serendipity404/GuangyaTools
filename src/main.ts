import { createApp } from 'vue';
import { receiveMasterTab } from './services/masterPlayer/tab';
import App from './App.vue';
import { installAuthCapture } from './services/authCapture';
import { createEntryHost } from './services/pageAdapter';
import { VideoThumbnailController } from './services/videoThumbnailController';
import { loadVideoThumbnailSettings } from './services/videoThumbnailSettings';

// This runs at document-start. The persisted setting is read synchronously and
// defaults off before any observer, IndexedDB database, or media request exists.
const bridge = installAuthCapture();
const masterTab = receiveMasterTab();
const thumbnailController = new VideoThumbnailController({
  bridge,
  initialEnabled: loadVideoThumbnailSettings().enabled,
});

function mount(): void {
  const host = createEntryHost();
  if (host.dataset.vueMounted === 'true') return;
  host.dataset.vueMounted = 'true';
  createApp(App, { thumbnailController, networkBridge: bridge, masterTab }).mount(host);
}

if (document.body) mount();
else document.addEventListener('DOMContentLoaded', mount, { once: true });

window.addEventListener('pagehide', () => {
  thumbnailController.dispose();
  bridge.dispose();
}, { once: true });
