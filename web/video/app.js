// The video page: signs and checks videos without uploading them. The work happens in /vendor/video-worker.js
// (source: examples/video-beacon/worker.mjs); this file only runs the page and the wallet connection.
const $ = (id) => document.getElementById(id);
const PROJECT_ID = 'b6e2a9dea4c173bca01c645f4a241a16'; // the same Reown project as the lab
const show = (id, on) => { $(id).hidden = !on; };

let mode = 'sign', file = null, busy = false;
let wc = null, starting = null, account = null, pairingUri = '', stopPairing = null, relayError = '', resultUrl = '';

// ---- The worker ----

let worker = null, sent = 0;
const waiting = new Map();
function call(task, args) {
  if (!worker) {
    worker = new Worker('/vendor/video-worker.js');
    worker.onmessage = ({ data }) => {
      if ('progress' in data) return busy && working(data.stage ?? $('stage').textContent, data.progress);
      const { resolve, reject } = waiting.get(data.id);
      waiting.delete(data.id);
      if ('error' in data) reject(new Error(data.error));
      else resolve(data.result);
    };
    worker.onerror = () => {
      for (const { reject } of waiting.values()) reject(new Error("The video tool stopped. Reload the page and try again."));
      waiting.clear();
      worker = null;
    };
  }
  return new Promise((resolve, reject) => {
    waiting.set(++sent, { resolve, reject });
    worker.postMessage({ id: sent, task, args });
  });
}

// ---- One step at a time ----

function working(text, value) {
  $('stage').textContent = text;
  if (value === undefined) $('bar').removeAttribute('value');
  else $('bar').value = value;
}
const INPUTS = ['tabSign', 'tabCheck', 'measure', 'check', 'connect', 'request', 'disconnect', 'signer', 'name'];
function lock(on) {
  busy = on;
  for (const id of INPUTS) $(id).disabled = on;
  $('drop').inert = $('corners').inert = on;
  if (!on) $('measure').disabled = $('check').disabled = !file;
  show('working', on);
}
async function step(text, work) {
  if (busy) return;
  $('error').textContent = '';
  lock(true);
  working(text);
  try {
    await work();
  } catch (e) {
    const message = e?.message ?? String(e);
    $('error').textContent = e?.code === 4001 || e?.code === 5000 || /user reject|denied|cancelled/i.test(message) ? 'Cancelled. Nothing was signed.' : message;
  } finally {
    lock(false);
  }
}

const list = (id, items) => $(id).replaceChildren(...items.map((x) => Object.assign(document.createElement('li'), { textContent: x.text ?? x, className: x.bad ? 'bad' : '' })));
const clock = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' });

// ---- Choosing ----

function reset() {
  for (const id of ['facts', 'warnings', 'wallet', 'result', 'asked']) show(id, false);
  show('signOptions', mode === 'sign');
  show('checkOptions', mode === 'check');
  show('measure', true);
  $('measure').disabled = $('check').disabled = !file;
  $('error').textContent = '';
  $('fileHint').textContent = file ? 'Choose or drop another to replace it.'
    : mode === 'sign' ? 'Use the finished edit. Anything changed after signing breaks the signature.' : 'For a video on a site, download it first.';
  $('tabSign').setAttribute('aria-pressed', mode === 'sign');
  $('tabCheck').setAttribute('aria-pressed', mode === 'check');
}
function take(f) {
  if (!f || busy) return;
  file = f;
  $('fileName').textContent = f.name;
  reset();
}
const setMode = (m) => { mode = m; reset(); };
$('tabSign').onclick = () => setMode('sign');
$('tabCheck').onclick = () => setMode('check');
$('file').onchange = (e) => take(e.target.files[0]);
$('corners').onchange = reset;
for (const type of ['dragover', 'dragleave', 'drop']) addEventListener(type, (e) => {
  e.preventDefault();
  $('drop').classList.toggle('over', type === 'dragover' && !busy);
  if (type === 'drop') take(e.dataTransfer.files[0]);
});

// ---- Results ----

function report(r, heading, summary) {
  $('verdict').textContent = heading;
  $('verdict').className = r.ok ? '' : 'bad';
  $('summary').textContent = summary;
  list('checks', [...r.checks.map((c) => ({ text: `${c.ok ? '✓' : '✗'} ${c.id}: ${c.detail}`, bad: !c.ok })), ...r.notes.map((c) => `Note, ${c.id}: ${c.detail}`)]);
  document.querySelector('#result details').open = !r.ok && r.checks.length > 0;
  show('preview', false);
  show('download', false);
  show('result', true);
  $('verdict').focus({ preventScroll: true });
  $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

$('check').onclick = () => step('Checking the picture, the sound and the codes…', async () => {
  show('result', false);
  const r = await call('verify', { file, signer: $('signer').value.trim() || undefined });
  const who = r.wallet?.confirmed ? r.wallet.name : r.wallet?.address ?? (r.key ? 'an unnamed key' : 'someone');
  const filmed = r.filmed ? `Its beacon was filmed on ${clock(r.filmed.from)}, by the phone's clock, and not before ${r.filmed.network} block ${r.filmed.blocks[0]}.`
    : r.unreadable ? "The beacon in the shot is too small to read in this copy, so the filming time isn't confirmed." : 'It has no filmed beacon, so nothing shows when it was filmed.';
  if (r.ok) report(r, `Signed by ${who}`, `This picture${r.checks.some((c) => c.id === 'sound matches') ? ' and sound are' : ' is'} what they signed. ${filmed}`);
  else if (!r.signed) report(r, 'Nobody signed this video', r.filmed ? 'It shows a beacon, but beacon codes alone could be copied from another video.' : "No Vestige codes were found. They may have been cropped out, or this copy may be too small to read.");
  else if (r.checks.every((c) => c.ok || c.id === 'ENS name' || c.id === 'expected signer')) {
    const other = r.checks.some((c) => c.id === 'expected signer' && !c.ok);
    report(r, other ? 'Signed, but not by the signer you expected' : `Signed, but not by ${r.wallet.name}`,
      `The video is unchanged since it was signed by ${r.wallet?.address ?? 'an unnamed key'}. ${other ? '' : 'That wallet claims a name that points elsewhere.'}`);
  } else report(r, "This video doesn't match its signature", 'It was changed after signing, or its codes come from another video. The failed checks are below.');
});

$('measure').onclick = () => step('Reading the picture, the sound and the filmed codes…', async () => {
  const v = await call('measure', { file, corner: document.querySelector('input[name=corner]:checked').value });
  const rows = [['Length', `${v.duration.toFixed(1)} s, ${v.segments} codes to add`], ['Sound', v.sound ? 'Will be signed' : 'None'],
    ['Filmed codes', v.filmed ? `${v.filmed.codes} found, all genuine` : 'None found']];
  if (v.filmed) rows.push(['Filmed', `${clock(v.filmed.from)}, by the phone's clock`], ['Network', v.filmed.network], ['Blocks', v.filmed.blocks.join(' to ')]);
  $('facts').replaceChildren(...rows.flatMap(([k, d]) => [Object.assign(document.createElement('dt'), { textContent: k }), Object.assign(document.createElement('dd'), { textContent: d })]));
  const warnings = v.filmed ? v.filmed.warnings : ['Without filmed codes, your signature shows who vouches for the video, but not when it was filmed.'];
  list('warnings', warnings);
  show('warnings', warnings.length > 0);
  show('facts', true);
  show('measure', false);
  show('wallet', true);
  $('wallet').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  startWallet().then((p) => { wc ??= p; if (!account && wc.session && wc.accounts[0]) adopt(wc.accounts[0]); }).catch(() => {}); // a wallet connected on an earlier visit
});

// ---- Wallet ----

const startWallet = () => (starting ??= initWallet().catch((e) => { starting = null; throw e; }));

async function initWallet() {
  if (!window.VestigeWallet) await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/wallet.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error("WalletConnect didn't load. Check your connection and try again."));
    document.head.append(script);
  });
  const p = await VestigeWallet.EthereumProvider.init({
    projectId: PROJECT_ID, showQrModal: false, optionalChains: [1], optionalMethods: ['personal_sign'],
    rpcMap: { 1: 'https://ethereum-rpc.publicnode.com' },
    metadata: { name: 'Vestige video', description: 'Signs videos in your browser', url: location.origin, icons: ['https://vestige.enigma.sh/assets/favicon.svg'] },
  });
  p.on('display_uri', (uri) => {
    pairingUri = uri;
    const qr = VestigeWallet.qrcode(0, 'M');
    qr.addData(uri);
    qr.make();
    $('qr').src = qr.createDataURL(6, 12);
    $('openWallet').href = uri;
    working('Waiting for your wallet…');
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
  const found = await call('name', { address }).catch(() => null);
  if (account !== address) return;
  $('name').placeholder = found ? 'No main ENS name found: type one, or sign as the address' : "ENS couldn't be reached: type your name";
  if (!$('name').value) $('name').value = found?.name ?? '';
}

$('connect').onclick = () => step('Opening a WalletConnect session…', async () => {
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
      // Keep this provider for the next try: a second one would share its storage and take its messages.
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
  setTimeout(() => ($('copy').textContent = 'Copy link'), 2000);
};
$('disconnect').onclick = () => step('Disconnecting…', async () => {
  await wc?.disconnect().catch(() => {});
  adopt(null);
});

$('request').onclick = () => step('Preparing the text to sign…', async () => {
  show('result', false);
  const { text } = await call('statement', { address: account, name: $('name').value.trim() });
  $('text').textContent = text;
  show('asked', true);
  working('Open your wallet and approve the signature…');
  const hex = '0x' + [...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const signature = await wc.request({ method: 'personal_sign', params: [hex, account] });
  working('Writing the signed video', 0);
  const { file: signed, report: r } = await call('finish', { signature });
  const who = r.wallet?.name || account;
  report(r, r.ok ? `Signed by ${who}, and checked` : "Written, but it failed its check. Don't publish it.", r.ok ? 'Download it and publish that file as it is. Any later edit breaks the signature.' : 'The failed checks are below.');
  show('wallet', false);
  URL.revokeObjectURL(resultUrl);
  resultUrl = URL.createObjectURL(signed);
  $('preview').src = $('download').href = resultUrl;
  $('download').download = file.name.replace(/\.[^.]*$/, '') + '-signed.mp4';
  show('preview', true);
  show('download', r.ok);
});

addEventListener('beforeunload', (e) => { if (busy) e.preventDefault(); });

if (!('VideoDecoder' in window && 'VideoEncoder' in window && 'OffscreenCanvas' in window)) {
  show('unsupported', true);
  lock(true);
  show('working', false);
}
else reset();
