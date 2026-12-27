// The page behind scripts/sign-video.mjs: pick a video, connect a wallet over WalletConnect, sign once.
const $ = (id) => document.getElementById(id);
const PROJECT_ID = 'b6e2a9dea4c173bca01c645f4a241a16'; // the same Reown project as the lab
const show = (id, on) => { $(id).hidden = !on; };

let file = null, given = null, wc = null, account = null, pairingUri = '', stopPairing = null, relayError = '';

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', body: body instanceof Blob ? body : JSON.stringify(body ?? {}) })
    .catch(() => { throw new Error('The local server stopped. Start it again in the terminal.'); });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error);
  return value;
}

// Runs one step with its button disabled, and reports failures in plain words.
async function step(button, message, work) {
  $('error').textContent = '';
  $('status').textContent = message;
  button.disabled = true;
  try {
    await work();
  } catch (e) {
    const text = e?.message ?? String(e);
    $('error').textContent = e?.code === 4001 || e?.code === 5000 || /reject|denied|cancel/i.test(text) ? 'Cancelled. Nothing was signed.' : text;
  } finally {
    $('status').textContent = '';
    button.disabled = false;
  }
}

// ---- 1. Video ----

function choose(name) {
  $('fileName').textContent = name;
  $('fileHint').textContent = 'Choose or drop another to replace it.';
  changed();
}
function changed() {
  for (const id of ['facts', 'warnings', 'sign', 'done', 'asked']) show(id, false);
  show('measure', true);
  $('measure').disabled = !file && !given;
}
const take = (f) => { if (f) { file = f; choose(f.name); } };
$('file').onchange = (e) => take(e.target.files[0]);
for (const type of ['dragover', 'dragleave', 'drop']) addEventListener(type, (e) => {
  e.preventDefault();
  $('drop').classList.toggle('over', type === 'dragover');
  if (type === 'drop' && !$('measure').hidden && !$('drop').inert) take(e.dataTransfer.files[0]);
});
$('corners').onchange = changed;
document.querySelector('input[value=tl]').checked = true;

const items = (id, texts) => $(id).replaceChildren(...texts.map((t) => Object.assign(document.createElement('li'), { textContent: t.text ?? t, className: t.bad ? 'bad' : '' })));

$('measure').onclick = () => step($('measure'), 'Reading the picture, the sound and the filmed codes…', async () => {
  $('drop').inert = $('corners').inert = true;
  try {
    const corner = document.querySelector('input[name=corner]:checked').value;
    const v = await post(`/measure?corner=${corner}` + (file ? '&name=' + encodeURIComponent(file.name) : ''), file ?? undefined);
    const clock = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });
    const rows = [['Length', `${v.duration.toFixed(1)} s, ${v.segments} codes to add`], ['Sound', v.sound ? 'will be signed' : 'none'],
      ['Filmed codes', v.filmed ? `${v.filmed.codes} found, all genuine` : 'none found']];
    if (v.filmed) rows.push(['Filmed', `${clock(v.filmed.from)} (phone's clock)`], ['Blocks', v.filmed.blocks.join(' to ')]);
    $('facts').replaceChildren(...rows.flatMap(([k, d]) => [Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: d })]));
    const warnings = v.filmed ? v.filmed.warnings : ["Without filmed codes, the signature proves who vouches for the video, but not when it was filmed."];
    items('warnings', warnings);
    show('warnings', warnings.length);
    show('facts', true);
    show('measure', false);
    show('sign', true);
    $('sign').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } finally {
    $('drop').inert = $('corners').inert = false;
  }
});

// ---- 2. Wallet ----

let starting = null;
const startWallet = () => (starting ??= initWallet().catch((e) => { starting = null; throw e; }));

async function initWallet() {
  const p = await VestigeWallet.EthereumProvider.init({
    projectId: PROJECT_ID, showQrModal: false, optionalChains: [1], optionalMethods: ['personal_sign'],
    rpcMap: { 1: 'https://ethereum-rpc.publicnode.com' },
    metadata: { name: 'Vestige video signer', description: 'Signs videos on this computer', url: location.origin, icons: ['https://vestige.enigma.sh/assets/favicon.svg'] },
  });
  p.on('display_uri', (uri) => {
    pairingUri = uri;
    const qr = VestigeWallet.qrcode(0, 'M');
    qr.addData(uri);
    qr.make();
    $('qr').src = qr.createDataURL(6, 12);
    $('status').textContent = 'Waiting for your wallet…';
    show('disconnected', false);
    show('pair', true);
    $('pair').dispatchEvent(new Event('ready'));
  });
  p.signer?.client?.core?.relayer?.on?.('relayer_error', (e) => { relayError = e?.message ?? String(e); });
  p.on('accountsChanged', (a) => { if (a[0] && a[0] !== account) adopt(a[0]); });
  p.on('disconnect', () => adopt(null));
  return p;
}

async function adopt(address) {
  account = address;
  show('pair', false);
  show('asked', false);
  show('disconnected', !address);
  show('connected', Boolean(address));
  if (!address) return;
  $('account').textContent = 'Connected: ' + address;
  $('name').value = '';
  $('name').placeholder = 'Looking up your ENS name…';
  const found = await post('/name', { address }).catch(() => null);
  if (account !== address) return;
  $('name').placeholder = found ? 'No main ENS name found: type one, or sign as the address' : "ENS couldn't be reached: type your name";
  if (!$('name').value) $('name').value = found?.name ?? '';
}

$('connect').onclick = () => step($('connect'), 'Opening a WalletConnect session…', async () => {
  wc ??= await startWallet();
  if (!wc.session) {
    try {
      await new Promise((resolve, reject) => {
        // The SDK retries a refused relay forever; give up if no pairing code arrives.
        const timer = setTimeout(() => reject(new Error('WalletConnect gave no pairing code within 20 s. ' + relayError)), 20000);
        $('pair').addEventListener('ready', () => clearTimeout(timer), { once: true });
        stopPairing = () => reject(new Error('Cancelled'));
        wc.connect().then(resolve, reject).finally(() => clearTimeout(timer));
      });
    } catch (e) {
      wc = starting = null; // a pending pairing can't be reused
      adopt(null);
      throw e;
    }
  }
  adopt(wc.accounts[0]);
});
$('cancel').onclick = () => stopPairing?.();
$('copy').onclick = async () => {
  await navigator.clipboard.writeText(pairingUri);
  $('copy').textContent = 'Copied';
  setTimeout(() => ($('copy').textContent = 'Copy link instead'), 2000);
};
$('disconnect').onclick = () => step($('disconnect'), 'Disconnecting…', async () => {
  await wc?.disconnect().catch(() => {});
  wc = starting = null;
  adopt(null);
});

$('request').onclick = () => step($('request'), 'Preparing the text to sign…', async () => {
  $('drop').inert = $('corners').inert = $('disconnect').disabled = true;
  try {
    const { text } = await post('/statement', { address: account, name: $('name').value.trim() });
    $('text').textContent = text;
    show('asked', true);
    $('status').textContent = 'Open your wallet and approve the signature…';
    const hex = '0x' + [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const signature = await wc.request({ method: 'personal_sign', params: [hex, account] });
    $('status').textContent = 'Writing the signed video, then checking it…';
    const r = await post('/finish', { signature });
    $('verdict').textContent = r.ok ? `Signed by ${r.signer}, and checked` : 'Written, but it failed its check. Don\'t publish it.';
    $('verdict').className = r.ok ? '' : 'bad';
    $('path').textContent = r.output;
    $('preview').src = '/result.mp4?' + Date.now();
    items('checks', [...r.checks.map((c) => ({ text: `${c.id}: ${c.detail}`, bad: !c.ok })), ...r.notes.map((c) => `Note, ${c.id}: ${c.detail}`), ...(r.error ? [{ text: r.error, bad: true }] : [])]);
    show('choose', false);
    show('sign', false);
    show('done', true);
  } finally {
    $('drop').inert = $('corners').inert = $('disconnect').disabled = false;
  }
});

$('reveal').onclick = () => step($('reveal'), '', () => post('/reveal'));
$('again').onclick = () => location.reload();
if (!navigator.platform.startsWith('Mac')) show('reveal', false);

// ---- Start ----

fetch('/given').then((r) => r.json()).then(({ name }) => { if (name && !file) { given = name; choose(name); } });
// Picks up a wallet connected on an earlier visit.
startWallet().then((p) => { if (wc) return; wc = p; if (p.session && p.accounts[0]) adopt(p.accounts[0]); }).catch(() => {});
