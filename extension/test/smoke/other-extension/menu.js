// What a password manager's inline menu does: a frame of its own page, in a closed shadow root, in every frame of the
// page. data-menu says it loaded
const host = document.createElement('div');
const frame = document.createElement('iframe');
frame.src = chrome.runtime.getURL('menu.html');
frame.onload = () => { document.documentElement.dataset.menu = 'loaded'; };
host.attachShadow({ mode: 'closed' }).append(frame);
document.body.append(host);
