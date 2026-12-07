const status = document.querySelector('#status');
const frame = document.querySelector('#frame');
const video = document.querySelector('#local-tab');
const xbox = document.querySelector('#xbox');
const tab = document.querySelector('#tab');
const key = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
let generation = 0;
let imageUrl;
let share;

function stop() {
  generation++;
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = undefined;
  frame.removeAttribute('src');
  frame.hidden = true;
  video.hidden = true;
  video.srcObject = null;
  share?.getTracks().forEach(track => track.stop());
  share = undefined;
  status.textContent = 'Preview stopped.';
}

async function watchXbox() {
  stop();
  if (!key) {
    status.textContent = 'Open the private link printed by the local viewer.';
    return;
  }
  const run = generation;
  status.textContent = 'Waiting for Xbox video…';
  while (run === generation) {
    let delay = 330;
    try {
      const response = await fetch('/frame', { headers: { authorization: `Bearer ${key}` }, cache: 'no-store',
        signal: AbortSignal.timeout(3000) });
      if (response.status === 401) {
        status.textContent = 'Open the current private viewer link.';
        return;
      }
      if (!response.ok) throw Error('No live frame');
      const blob = await response.blob();
      if (run !== generation) return;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
      frame.src = imageUrl = URL.createObjectURL(blob);
      frame.hidden = false;
      status.textContent = 'Xbox live';
    } catch {
      if (run !== generation) return;
      frame.hidden = true;
      status.textContent = 'Waiting for Xbox video…';
      delay = 1000;
    }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

tab.onclick = async () => {
  stop();
  const run = generation;
  try {
    const selected = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'browser' }, audio: false });
    const track = selected.getVideoTracks()[0];
    if (run !== generation || !track || track.getSettings().displaySurface !== 'browser') {
      selected.getTracks().forEach(item => item.stop());
      if (run === generation) status.textContent = 'Select a browser tab to preview it.';
      return;
    }
    share = selected;
    video.srcObject = selected;
    video.hidden = false;
    track.addEventListener('ended', stop, { once: true });
    status.textContent = 'Tab preview stays in this browser.';
  } catch {
    if (run === generation) status.textContent = 'No browser tab is being previewed.';
  }
};
xbox.onclick = watchXbox;
document.querySelector('#stop').onclick = stop;
if (!navigator.mediaDevices?.getDisplayMedia) tab.disabled = true;
void watchXbox();
