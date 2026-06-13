const express = require('express');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Api } = require('telegram/tl');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const SESSION_FILE = path.join(__dirname, 'session.txt');

function loadSession() {
  try { return fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : ''; } catch(e) { return ''; }
}
function saveSession(str) {
  try { fs.writeFileSync(SESSION_FILE, str, 'utf8'); } catch(e) {}
}

var auth = {
  apiId: 0,
  apiHash: '',
  phone: '',
  phoneCodeHash: '',
  client: null,
  connected: false,
  step: 'idle'
};

var state = {
  messages: [],
  chatId: '',
  running: false,
  logs: [],
  delay: 1000,
  typingDelay: 2000,
  stats: { sent: 0, errors: 0, loops: 0 }
};

function addLog(msg, type) {
  type = type || 'info';
  state.logs.unshift({ msg: String(msg), type: type, time: new Date().toLocaleTimeString('tr-TR') });
  if (state.logs.length > 300) state.logs.pop();
}

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

(async function() {
  var saved = loadSession();
  if (!saved) return;
  try {
    var cfg = null;
    try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth.json'), 'utf8')); } catch(e) {}
    if (!cfg || !cfg.apiId || !cfg.apiHash) return;
    var client = new TelegramClient(new StringSession(saved), cfg.apiId, cfg.apiHash, { connectionRetries: 3 });
    await client.connect();
    if (await client.isUserAuthorized()) {
      auth.client = client;
      auth.apiId = cfg.apiId;
      auth.apiHash = cfg.apiHash;
      auth.connected = true;
      auth.step = 'done';
      addLog('Oturum geri yuklendi — bagli!', 'success');
    }
  } catch(e) { addLog('Oturum yuklenemedi: ' + e.message, 'warn'); }
})();

app.post('/api/auth/init', async function(req, res) {
  var apiId = parseInt(req.body.apiId);
  var apiHash = (req.body.apiHash || '').trim();
  var phone = (req.body.phone || '').trim();
  if (!apiId || !apiHash || !phone) return res.json({ ok: false, error: 'API ID, API Hash ve telefon numarasi gerekli' });
  try {
    if (auth.client) { try { await auth.client.disconnect(); } catch(e) {} }
    var client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
    await client.connect();
    var result = await client.sendCode({ apiId: apiId, apiHash: apiHash }, phone);
    auth.client = client;
    auth.apiId = apiId;
    auth.apiHash = apiHash;
    auth.phone = phone;
    auth.phoneCodeHash = result.phoneCodeHash;
    auth.connected = false;
    auth.step = 'code_sent';
    addLog('Dogrulama kodu gonderildi: ' + phone, 'info');
    res.json({ ok: true });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/auth/verify', async function(req, res) {
  var code = (req.body.code || '').trim();
  if (!code) return res.json({ ok: false, error: 'Kodu girin' });
  if (auth.step !== 'code_sent') return res.json({ ok: false, error: 'Once telefon numaranizi gonderin' });
  try {
    await auth.client.signIn({ phone: auth.phone, phoneCode: code, phoneCodeHash: auth.phoneCodeHash });
    var session = auth.client.session.save();
    saveSession(session);
    fs.writeFileSync(path.join(__dirname, 'auth.json'), JSON.stringify({ apiId: auth.apiId, apiHash: auth.apiHash }));
    auth.connected = true;
    auth.step = 'done';
    addLog('Giris basarili! Userbot aktif.', 'success');
    res.json({ ok: true });
  } catch(e) {
    var msg = e.message || '';
    if (msg.indexOf('SESSION_PASSWORD_NEEDED') !== -1 || e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      auth.step = 'need_2fa';
      addLog('2FA sifresi gerekli', 'warn');
      res.json({ ok: true, need2fa: true });
    } else {
      res.json({ ok: false, error: msg });
    }
  }
});

app.post('/api/auth/2fa', async function(req, res) {
  var password = (req.body.password || '');
  if (!password) return res.json({ ok: false, error: '2FA sifresini girin' });
  if (auth.step !== 'need_2fa') return res.json({ ok: false, error: 'Gecersiz adim' });
  try {
    await auth.client.signInWithPassword(
      { apiId: auth.apiId, apiHash: auth.apiHash },
      { password: async function() { return password; }, onError: async function(e) { throw e; } }
    );
    var session = auth.client.session.save();
    saveSession(session);
    fs.writeFileSync(path.join(__dirname, 'auth.json'), JSON.stringify({ apiId: auth.apiId, apiHash: auth.apiHash }));
    auth.connected = true;
    auth.step = 'done';
    addLog('2FA dogrulandi! Userbot aktif.', 'success');
    res.json({ ok: true });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/auth/logout', async function(req, res) {
  try {
    if (auth.client) {
      try { await auth.client.invoke(new Api.auth.LogOut({})); } catch(e) {}
      try { await auth.client.disconnect(); } catch(e) {}
    }
    auth.client = null; auth.connected = false; auth.step = 'idle';
    try { fs.unlinkSync(SESSION_FILE); } catch(e) {}
    try { fs.unlinkSync(path.join(__dirname, 'auth.json')); } catch(e) {}
    state.running = false;
    addLog('Cikis yapildi', 'warn');
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

app.get('/api/auth/status', function(req, res) {
  res.json({ connected: auth.connected, step: auth.step, phone: auth.phone ? auth.phone.slice(0,5)+'****' : '' });
});

app.post('/api/messages/set', function(req, res) {
  state.messages = req.body.messages.filter(function(m) { return m.trim() !== ''; });
  addLog(state.messages.length + ' mesaj guncellendi', 'info');
  res.json({ ok: true });
});

app.post('/api/chatid/set', function(req, res) {
  state.chatId = (req.body.chatId || '').trim();
  addLog('Chat ID: ' + state.chatId, 'info');
  res.json({ ok: true });
});

app.post('/api/delay/set', function(req, res) {
  state.delay = Math.max(0, parseInt(req.body.delay) || 0);
  state.typingDelay = Math.max(0, parseInt(req.body.typingDelay) || 0);
  addLog('Gecikme: ' + state.delay + 'ms | Typing: ' + state.typingDelay + 'ms', 'info');
  res.json({ ok: true });
});

app.post('/api/start', function(req, res) {
  if (!auth.connected) return res.json({ ok: false, error: 'Once Telegram hesabiniza giris yapin' });
  if (state.running) return res.json({ ok: false, error: 'Zaten calisiyor' });
  if (!state.messages.length) return res.json({ ok: false, error: 'En az 1 mesaj girin ve kaydedin' });
  if (!state.chatId) return res.json({ ok: false, error: 'Chat ID girin' });
  state.running = true;
  state.stats = { sent: 0, errors: 0, loops: 0 };
  addLog('Spam basladi! Hic durmayacak.', 'success');
  runSpam();
  res.json({ ok: true });
});

app.post('/api/stop', function(req, res) {
  state.running = false;
  addLog('Spam durduruldu', 'warn');
  res.json({ ok: true });
});

app.get('/api/state', function(req, res) {
  res.json({
    connected: auth.connected,
    authStep: auth.step,
    phone: auth.phone ? auth.phone.slice(0,5)+'****' : '',
    messages: state.messages,
    chatId: state.chatId,
    running: state.running,
    logs: state.logs.slice(0, 60),
    delay: state.delay,
    typingDelay: state.typingDelay,
    stats: state.stats
  });
});

async function runSpam() {
  while (state.running) {
    if (!auth.connected || !auth.client) {
      addLog('Baglanti yok — 3sn bekliyor...', 'warn');
      await sleep(3000);
      continue;
    }
    if (!state.messages.length || !state.chatId) {
      addLog('Mesaj veya Chat ID eksik — 3sn bekliyor...', 'warn');
      await sleep(3000);
      continue;
    }
    state.stats.loops++;
    for (var i = 0; i < state.messages.length; i++) {
      if (!state.running) return;
      var msg = state.messages[i];
      try {
        try {
          await auth.client.invoke(new Api.messages.SetTyping({
            peer: state.chatId,
            action: new Api.SendMessageTypingAction()
          }));
          addLog('Yaziyor...', 'info');
        } catch(te) {}
        if (state.typingDelay > 0) await sleep(state.typingDelay);
        if (!state.running) return;
        await auth.client.sendMessage(state.chatId, { message: msg });
        state.stats.sent++;
        addLog('✓ Gonderildi: "' + msg.substring(0, 40) + (msg.length > 40 ? '...' : '') + '"', 'success');
      } catch(e) {
        state.stats.errors++;
        addLog('✗ Hata: ' + e.message, 'error');
        if (e.message && e.message.indexOf('FLOOD_WAIT') !== -1) {
          var wait = parseInt((e.message.match(/\d+/) || ['10'])[0]) * 1000;
          addLog('FloodWait — ' + (wait/1000) + 'sn bekleniyor...', 'warn');
          await sleep(wait);
        }
      }
      if (state.delay > 0 && state.running) await sleep(state.delay);
    }
    addLog('Dongu ' + state.stats.loops + ' tamamlandi — yeniden basliyor...', 'info');
  }
}

var HTML = '<!DOCTYPE html><html lang="tr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Wazer Spammer Lux</title>' +
'<style>@import url("https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap");' +
':root{--bg:#050508;--s:#0d0d14;--s2:#12121e;--b:#1e1e30;--a:#7c3aed;--a2:#a855f7;--g2:#fbbf24;--ok:#10b981;--er:#ef4444;--wa:#f59e0b;--t:#e2e8f0;--t2:#94a3b8;--t3:#64748b;}' +
'*{margin:0;padding:0;box-sizing:border-box;}' +
'body{font-family:"Inter",sans-serif;background:var(--bg);color:var(--t);min-height:100vh;background-image:radial-gradient(ellipse 80% 50% at 50% -20%,rgba(124,58,237,.15) 0%,transparent 70%);}' +
'.hdr{text-align:center;padding:40px 20px 24px;}' +
'.badge{display:inline-flex;align-items:center;gap:6px;background:linear-gradient(135deg,rgba(124,58,237,.2),rgba(168,85,247,.1));border:1px solid rgba(124,58,237,.3);border-radius:100px;padding:6px 16px;font-size:11px;font-weight:600;letter-spacing:2px;text-transform:uppercase;color:var(--a2);margin-bottom:16px;}' +
'h1{font-size:clamp(32px,5vw,64px);font-weight:900;letter-spacing:-2px;background:linear-gradient(135deg,#fff 0%,var(--a2) 40%,var(--g2) 100%);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;margin-bottom:8px;}' +
'.sub{color:var(--t3);font-size:13px;}.sb{display:flex;justify-content:center;gap:20px;margin-top:20px;flex-wrap:wrap;}' +
'.st{text-align:center;min-width:60px;}.sv{font-size:24px;font-weight:800;background:linear-gradient(135deg,var(--a2),var(--g2));-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;}.sl{font-size:10px;color:var(--t3);text-transform:uppercase;letter-spacing:1px;margin-top:2px;}' +
'.w{max-width:1100px;margin:0 auto;padding:0 20px 60px;display:grid;grid-template-columns:1fr 1fr;gap:16px;}@media(max-width:768px){.w{grid-template-columns:1fr;}}' +
'.c{background:var(--s);border:1px solid var(--b);border-radius:20px;padding:22px;position:relative;overflow:hidden;}.c::before{content:"";position:absolute;top:0;left:0;right:0;height:1px;background:linear-gradient(90deg,transparent,rgba(124,58,237,.5),transparent);}.f{grid-column:1/-1;}' +
'.ct{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:2px;color:var(--t3);margin-bottom:18px;display:flex;align-items:center;gap:8px;}.ic{width:26px;height:26px;border-radius:8px;background:linear-gradient(135deg,rgba(124,58,237,.3),rgba(168,85,247,.2));display:flex;align-items:center;justify-content:center;font-size:13px;}' +
'input,textarea{width:100%;background:var(--s2);border:1px solid var(--b);border-radius:11px;padding:11px 14px;color:var(--t);font-size:14px;font-family:"Inter",sans-serif;outline:none;transition:border-color .2s,box-shadow .2s;}input:focus,textarea:focus{border-color:var(--a);box-shadow:0 0 0 3px rgba(124,58,237,.15);}input::placeholder,textarea::placeholder{color:var(--t3);}textarea{resize:vertical;min-height:160px;line-height:1.8;font-size:13px;}' +
'.ir{display:flex;gap:8px;margin-bottom:10px;}.ir input{flex:1;}.g2{display:grid;grid-template-columns:1fr 1fr;gap:8px;}.g3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;}' +
'button{border:none;border-radius:11px;padding:11px 18px;font-size:13px;font-weight:600;cursor:pointer;transition:all .2s;font-family:"Inter",sans-serif;}' +
'.bp{background:linear-gradient(135deg,var(--a),var(--a2));color:#fff;box-shadow:0 4px 16px rgba(124,58,237,.3);}.bp:hover{transform:translateY(-1px);}' +
'.bo{background:linear-gradient(135deg,var(--ok),#059669);color:#fff;box-shadow:0 4px 16px rgba(16,185,129,.25);}.bo:hover{transform:translateY(-1px);}' +
'.br{background:rgba(239,68,68,.15);color:var(--er);border:1px solid rgba(239,68,68,.2);}' +
'.bgo{width:100%;padding:16px;font-size:15px;font-weight:800;letter-spacing:1px;text-transform:uppercase;border-radius:14px;background:linear-gradient(135deg,var(--ok),#059669);color:#fff;box-shadow:0 4px 24px rgba(16,185,129,.3);}.bgo:hover{transform:translateY(-2px);}' +
'.bsp{width:100%;padding:16px;font-size:15px;font-weight:800;letter-spacing:1px;text-transform:uppercase;border-radius:14px;background:linear-gradient(135deg,var(--er),#dc2626);color:#fff;box-shadow:0 4px 24px rgba(239,68,68,.3);}.bsp:hover{transform:translateY(-2px);}' +
'.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;animation:pulse 2s infinite;}.dr{background:var(--ok);box-shadow:0 0 8px var(--ok);}.ds{background:var(--t3);animation:none;}.dw{background:var(--wa);box-shadow:0 0 8px var(--wa);}@keyframes pulse{0%,100%{opacity:1;transform:scale(1);}50%{opacity:.6;transform:scale(.9);}}' +
'.sbar{display:flex;align-items:center;gap:10px;padding:14px 18px;border-radius:12px;margin-bottom:14px;border:1px solid var(--b);}.sbr{background:linear-gradient(135deg,rgba(16,185,129,.1),rgba(5,150,105,.05));border-color:rgba(16,185,129,.2);}.sbs{background:var(--s2);}.sbw{background:linear-gradient(135deg,rgba(245,158,11,.08),transparent);border-color:rgba(245,158,11,.2);}.stx{font-size:13px;font-weight:600;}' +
'.lg{background:var(--s2);border:1px solid var(--b);border-radius:13px;height:280px;overflow-y:auto;padding:10px;font-family:"Courier New",monospace;font-size:11px;display:flex;flex-direction:column;gap:3px;}.lg::-webkit-scrollbar{width:3px;}.lg::-webkit-scrollbar-thumb{background:var(--b);border-radius:2px;}' +
'.le{display:flex;gap:8px;padding:3px 7px;border-radius:5px;align-items:flex-start;line-height:1.4;}.lt{color:var(--t3);font-size:10px;white-space:nowrap;padding-top:1px;}.ls{color:var(--ok);background:rgba(16,185,129,.05);}.ler{color:var(--er);background:rgba(239,68,68,.05);}.lw{color:var(--wa);background:rgba(245,158,11,.05);}.li{color:var(--t2);}' +
'.dv{height:1px;background:var(--b);margin:14px 0;}.lb{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:var(--t3);margin-bottom:7px;display:block;}.ht{font-size:11px;color:var(--t3);margin-top:5px;}' +
'.mc{display:inline-flex;align-items:center;background:rgba(124,58,237,.15);border:1px solid rgba(124,58,237,.2);border-radius:100px;padding:2px 10px;font-size:11px;color:var(--a2);margin-left:auto;}' +
'.step{display:none;flex-direction:column;gap:10px;}.step.active{display:flex;}' +
'.tag{display:inline-flex;align-items:center;gap:4px;border-radius:6px;padding:3px 10px;font-size:11px;font-weight:600;}.tag-ok{background:rgba(16,185,129,.15);color:var(--ok);border:1px solid rgba(16,185,129,.2);}.tag-wa{background:rgba(245,158,11,.1);color:var(--wa);border:1px solid rgba(245,158,11,.2);}.tag-er{background:rgba(239,68,68,.1);color:var(--er);border:1px solid rgba(239,68,68,.2);}' +
'.ibox{background:rgba(124,58,237,.08);border:1px solid rgba(124,58,237,.2);border-radius:10px;padding:12px;font-size:12px;color:var(--t2);line-height:1.6;}.ibox a{color:var(--a2);text-decoration:none;}' +
'</style></head><body>' +
'<div class="hdr"><div class="badge">&#9113; Lux Userbot v4.0</div><h1>Wazer Spammer</h1>' +
'<p class="sub">Telegram Userbot &middot; Telefon Girisi &middot; 2FA &middot; Typing &middot; Sonsuz Dongu</p>' +
'<div class="sb"><div class="st"><div class="sv" id="stS">0</div><div class="sl">Gonderildi</div></div><div class="st"><div class="sv" id="stE">0</div><div class="sl">Hata</div></div><div class="st"><div class="sv" id="stL">0</div><div class="sl">Dongu</div></div><div class="st"><div class="sv" id="stM">0</div><div class="sl">Mesaj</div></div></div></div>' +
'<div class="w">' +
'<div class="c f"><div class="ct"><div class="ic">&#x1F511;</div>Telegram Giris &mdash; Userbot<div style="margin-left:auto" id="authTag"><span class="tag tag-er">Bagli Degil</span></div></div>' +
'<div class="step active" id="stepInit">' +
'<div class="ibox">&#x2139; <b>API ID ve Hash icin:</b> <a href="https://my.telegram.org" target="_blank">my.telegram.org</a> &rarr; API Development Tools &rarr; App olustur</div>' +
'<div class="g3"><div><label class="lb">API ID</label><input type="number" id="apiId" placeholder="12345678" /></div><div><label class="lb">API Hash</label><input type="text" id="apiHash" placeholder="abcdef123..." /></div><div><label class="lb">Telefon (+90...)</label><input type="tel" id="phone" placeholder="+905551234567" /></div></div>' +
'<button class="bo" style="width:100%" onclick="sendCode()">&#x1F4F1; Kod Gonder</button></div>' +
'<div class="step" id="stepCode">' +
'<div class="sbar sbw"><div class="dot dw"></div><span class="stx">Telegram veya SMS ile dogrulama kodu gonderildi</span></div>' +
'<label class="lb">Dogrulama Kodu</label><div class="ir"><input type="text" id="otpCode" placeholder="12345" maxlength="6" /><button class="bp" onclick="verifyCode()">Dogrula</button></div>' +
'<button class="br" onclick="backToInit()" style="width:100%;margin-top:4px">&#x2190; Geri Don</button></div>' +
'<div class="step" id="step2fa">' +
'<div class="sbar sbw"><div class="dot dw"></div><span class="stx">Hesabinizda 2 Adimli Dogrulama (2FA) aktif</span></div>' +
'<label class="lb">2FA Sifresi</label><div class="ir"><input type="password" id="tfaPass" placeholder="Sifrenizi girin" /><button class="bp" onclick="verify2fa()">Gir</button></div></div>' +
'<div class="step" id="stepDone">' +
'<div class="sbar sbr"><div class="dot dr"></div><span class="stx" id="doneText">Userbot aktif! Spam panelini kullanabilirsiniz.</span></div>' +
'<button class="br" style="width:100%" onclick="doLogout()">&#x1F6AA; Cikis Yap</button></div></div>' +
'<div class="c"><div class="ct"><div class="ic">&#x2699;</div>Spam Ayarlari</div>' +
'<label class="lb">Hedef Chat ID / @username</label><input type="text" id="cId" placeholder="-100xxxxxxxxxx veya @username" /><div class="ht">Sayisal ID, @kullanici veya grup linki</div>' +
'<div class="dv"></div><div class="g2"><div><label class="lb">Mesaj Gecikme (ms)</label><input type="number" id="dly" value="1000" min="0" /><div class="ht">0 = max hiz</div></div><div><label class="lb">Typing Suresi (ms)</label><input type="number" id="tdly" value="2000" min="0" /><div class="ht">Yaziyor goster</div></div></div>' +
'<div class="dv"></div><button class="bp" style="width:100%" onclick="saveSettings()">Ayarlari Kaydet</button></div>' +
'<div class="c f"><div class="ct"><div class="ic">&#x1F4AC;</div>Mesaj Listesi<div class="mc" id="mc">0 mesaj</div></div>' +
'<label class="lb">Her satir bir mesaj &middot; Typing efektiyle sonsuz dongu &middot; Hata olsa bile devam</label>' +
'<textarea id="msgs" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>' +
'<div style="margin-top:8px;display:flex;gap:8px;align-items:center;"><button class="bp" onclick="saveMsgs()">Mesajlari Kaydet</button><span class="ht">Baslatmadan once kaydedin</span></div></div>' +
'<div class="c"><div class="ct"><div class="ic">&#x1F680;</div>Kontrol</div>' +
'<div class="sbar sbs" id="sbar"><div class="dot ds" id="sdot"></div><span class="stx" id="stxt">Durdu</span></div>' +
'<div style="display:flex;flex-direction:column;gap:8px;"><button class="bgo" id="btnGo" onclick="startSpam()">&#x25B6; BASLAT</button><button class="bsp" id="btnSp" onclick="stopSpam()" style="display:none">&#x23F9; DURDUR</button></div></div>' +
'<div class="c"><div class="ct"><div class="ic">&#x1F4CB;</div>Canli Loglar</div><div class="lg" id="logBox"><div class="le li"><span class="lt">--:--:--</span><span>Panel hazir. Giris yapin.</span></div></div></div>' +
'</div>' +
'<script>' +
'async function req(p,b){try{var o=b!==undefined?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}:{};var r=await fetch(p,o);return await r.json();}catch(e){return{ok:false,error:e.message};}}' +
'function showStep(s){["stepInit","stepCode","step2fa","stepDone"].forEach(function(id){var el=document.getElementById(id);if(el)el.className="step"+(id===s?" active":"");});}' +
'function setTag(type,txt){var el=document.getElementById("authTag");var cls={ok:"tag-ok",wa:"tag-wa",er:"tag-er"};el.innerHTML="<span class=\\"tag "+(cls[type]||"tag-er")+"\\">"+txt+"</span>";}' +
'async function sendCode(){var a=document.getElementById("apiId").value.trim(),h=document.getElementById("apiHash").value.trim(),p=document.getElementById("phone").value.trim();if(!a||!h||!p)return alert("Tum alanlari doldurun!");var btn=event.target;btn.textContent="Gonderiliyor...";btn.disabled=true;var r=await req("/api/auth/init",{apiId:parseInt(a),apiHash:h,phone:p});btn.textContent="Kod Gonder";btn.disabled=false;if(r.ok){showStep("stepCode");setTag("wa","Kod Bekleniyor");}else alert("Hata: "+r.error);}' +
'async function verifyCode(){var c=document.getElementById("otpCode").value.trim();if(!c)return alert("Kodu girin!");var btn=event.target;btn.textContent="Dogrulanıyor...";btn.disabled=true;var r=await req("/api/auth/verify",{code:c});btn.textContent="Dogrula";btn.disabled=false;if(r.ok){if(r.need2fa){showStep("step2fa");setTag("wa","2FA Gerekli");}else{showStep("stepDone");setTag("ok","Bagli &#x2713;");}}else alert("Hata: "+r.error);}' +
'async function verify2fa(){var p=document.getElementById("tfaPass").value;if(!p)return alert("Sifre girin!");var btn=event.target;btn.textContent="Dogrulanıyor...";btn.disabled=true;var r=await req("/api/auth/2fa",{password:p});btn.textContent="Gir";btn.disabled=false;if(r.ok){showStep("stepDone");setTag("ok","Bagli &#x2713;");}else alert("Hata: "+r.error);}' +
'function backToInit(){showStep("stepInit");setTag("er","Bagli Degil");}' +
'async function doLogout(){if(!confirm("Cikis yapmak istiyor musunuz?"))return;await req("/api/auth/logout",{});showStep("stepInit");setTag("er","Bagli Degil");}' +
'async function saveSettings(){var c=document.getElementById("cId").value.trim();if(!c)return alert("Chat ID girin!");var r1=await req("/api/chatid/set",{chatId:c});var r2=await req("/api/delay/set",{delay:parseInt(document.getElementById("dly").value)||0,typingDelay:parseInt(document.getElementById("tdly").value)||0});if(r1.ok&&r2.ok)alert("Ayarlar kaydedildi!");else alert("Hata olustu!");}' +
'async function saveMsgs(){var raw=document.getElementById("msgs").value;var msgs=raw.split("\\n").filter(function(m){return m.trim()!=="";});if(!msgs.length)return alert("En az 1 mesaj girin!");var r=await req("/api/messages/set",{messages:msgs});if(r.ok){document.getElementById("mc").textContent=msgs.length+" mesaj";alert(msgs.length+" mesaj kaydedildi!");}else alert("Hata: "+r.error);}' +
'async function startSpam(){var r=await req("/api/start",{});if(!r.ok)alert("Hata: "+r.error);refresh();}' +
'async function stopSpam(){await req("/api/stop",{});refresh();}' +
'function renderLogs(logs){var el=document.getElementById("logBox");if(!logs.length)return;var map={success:"ls",error:"ler",warn:"lw",info:"li"};var h="";for(var i=0;i<logs.length;i++){var l=logs[i];h+="<div class=\\"le "+(map[l.type]||"li")+"\\"><span class=\\"lt\\">"+l.time+"</span><span>"+l.msg+"</span></div>";}el.innerHTML=h;}' +
'async function refresh(){try{var d=await req("/api/state");document.getElementById("stS").textContent=d.stats.sent.toLocaleString();document.getElementById("stE").textContent=d.stats.errors;document.getElementById("stL").textContent=d.stats.loops;document.getElementById("stM").textContent=d.messages.length;document.getElementById("mc").textContent=d.messages.length+" mesaj";renderLogs(d.logs);var run=d.running;document.getElementById("sdot").className="dot "+(run?"dr":"ds");document.getElementById("stxt").textContent=run?"Calisiyor — Typing + Sonsuz Dongu":"Durdu";document.getElementById("sbar").className="sbar "+(run?"sbr":"sbs");document.getElementById("btnGo").style.display=run?"none":"block";document.getElementById("btnSp").style.display=run?"block":"none";if(d.connected&&d.authStep==="done"){showStep("stepDone");setTag("ok","Bagli &#x2713; "+d.phone);}}catch(e){}}' +
'setInterval(refresh,2000);refresh();' +
'document.getElementById("msgs").addEventListener("input",function(){document.getElementById("mc").textContent=this.value.split("\\n").filter(function(m){return m.trim();}).length+" mesaj";});' +
'document.getElementById("otpCode").addEventListener("keydown",function(e){if(e.key==="Enter")verifyCode();});' +
'document.getElementById("tfaPass").addEventListener("keydown",function(e){if(e.key==="Enter")verify2fa();});' +
'<\/script></body></html>';

app.get('/', function(req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML);
});

var PORT = process.env.PORT || 3000;
app.listen(PORT, function() {
  console.log('Wazer Spammer Lux Userbot -> port ' + PORT);
});