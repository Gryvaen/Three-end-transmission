/**
 * LanRoom 前端：WebSocket 群聊 / 私信、断点续传上传、连接信息（二维码）、房间口令。
 * 协议约定见 README —— presence 广播在线列表，message 投递聊天内容（to 为空即群发）。
 */

const STORAGE_KEY = "lanroom-device-name";
const DEVICE_KEY_KEY = "lanroom-device-key";
/** 旧版直接上报的设备 ID，升级后清理 */
const LEGACY_DEVICE_ID_KEY = "lanroom-device-id";
const UPLOAD_KEY_PREFIX = "lanroom-upload:";
const UPLOAD_MAX_RETRIES = 10;
const FILE_ID_RE = /^[a-f0-9]{32}$/;

/** 手机布局断点，与 style.css 中的 @media (max-width: 760px) 保持一致 */
const mobileLayout = window.matchMedia("(max-width: 760px)");

/** 各平台显示名、设备图标（index.html 里的 #i-phone / #i-laptop / #i-desktop）与默认昵称 */
const platformUI = {
  android: { label: "Android", icon: "phone", defaultName: "Android 设备", namePlaceholder: "例如：小明的手机" },
  ios: { label: "iOS", icon: "phone", defaultName: "iPhone / iPad", namePlaceholder: "例如：小红的 iPhone" },
  windows: { label: "Windows", icon: "desktop", defaultName: "Windows PC", namePlaceholder: "例如：客厅台式机" },
  linux: { label: "Linux", icon: "laptop", defaultName: "Linux 设备", namePlaceholder: "例如：arch-pc" },
  macos: { label: "macOS", icon: "laptop", defaultName: "Mac", namePlaceholder: "例如：MacBook" },
  unknown: { label: "未知系统", icon: "desktop", defaultName: "我的设备", namePlaceholder: "例如：我的设备" },
};

function platformOf(key) {
  return platformUI[key] ? key : "unknown";
}

function iconSVG(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/** 设备头像：单色设备图标（手机 / 笔记本 / 台式机），可带在线绿点 */
function avatarHTML(platform, { size = "", presence = false } = {}) {
  const key = platformOf(platform);
  return `<span class="avatar${size ? ` avatar-${size}` : ""}" title="${platformUI[key].label}">${iconSVG(platformUI[key].icon)}${presence ? '<span class="presence"></span>' : ""}</span>`;
}

/** 文件图标：单色线框折角文档，中间写扩展名（样式见 .ficon） */
function fileIconSVG(name) {
  const m = /\.([a-z0-9]{1,8})$/i.exec(String(name || ""));
  const label = (m ? m[1] : "file").slice(0, 4).toUpperCase();
  const fontSize = label.length > 3 ? 7 : 8;
  return `<svg class="ficon" viewBox="0 0 36 44" aria-hidden="true">
    <path class="ficon-body" d="M7 1.5h15.5l9 9V39a3.5 3.5 0 0 1-3.5 3.5H7A3.5 3.5 0 0 1 3.5 39V5A3.5 3.5 0 0 1 7 1.5z"/>
    <path class="ficon-fold" d="M22.5 1.5V7a3.5 3.5 0 0 0 3.5 3.5h5.5"/>
    <text class="ficon-text" x="17.5" y="30" text-anchor="middle" font-size="${fontSize}">${escapeHTML(label)}</text>
  </svg>`;
}

// DOM 引用集中管理，避免重复 querySelector
const els = {
  joinScreen: document.getElementById("join-screen"),
  chatScreen: document.getElementById("chat-screen"),
  sidebar: document.getElementById("sidebar"),
  sidebarBackdrop: document.getElementById("sidebar-backdrop"),
  platformBadge: document.getElementById("platform-badge"),
  toggleDevicesBtn: document.getElementById("toggle-devices-btn"),
  deviceName: document.getElementById("device-name"),
  joinBtn: document.getElementById("join-btn"),
  showInfoBtn: document.getElementById("show-info-btn"),
  leaveBtn: document.getElementById("leave-btn"),
  infoPanelBtn: document.getElementById("info-panel-btn"),
  deviceList: document.getElementById("device-list"),
  onlineCount: document.getElementById("online-count"),
  messages: document.getElementById("messages"),
  messageInput: document.getElementById("message-input"),
  sendBtn: document.getElementById("send-btn"),
  attachBtn: document.getElementById("attach-btn"),
  fileInput: document.getElementById("file-input"),
  connStatus: document.getElementById("conn-status"),
  selfLabel: document.getElementById("self-label"),
  infoDialog: document.getElementById("info-dialog"),
  closeInfoBtn: document.getElementById("close-info-btn"),
  urlList: document.getElementById("url-list"),
  qrJoin: document.getElementById("qr-join"),
  qrJoinUrl: document.getElementById("qr-join-url"),
  copyChatBtn: document.getElementById("copy-chat-btn"),
  pinRow: document.getElementById("pin-row"),
  pinInput: document.getElementById("pin-input"),
  chatMain: document.getElementById("chat-main"),
  dropOverlay: document.getElementById("drop-overlay"),
  dropTarget: document.getElementById("drop-target"),
  targetBar: document.getElementById("target-bar"),
  targetName: document.getElementById("target-name"),
  targetOffline: document.getElementById("target-offline"),
  targetClear: document.getElementById("target-clear"),
  imageViewer: document.getElementById("image-viewer"),
  imageViewerImg: document.getElementById("image-viewer-img"),
  imageViewerDownload: document.getElementById("image-viewer-download"),
  imageViewerClose: document.getElementById("image-viewer-close"),
  dmHint: document.getElementById("dm-hint"),
  peerCount: document.getElementById("peer-count"),
  chatTitle: document.getElementById("chat-title"),
  chatMeta: document.getElementById("chat-meta"),
  dmBadge: document.getElementById("dm-badge"),
  groupItem: document.getElementById("group-item"),
  groupSub: document.getElementById("group-sub"),
  closeDevicesBtn: document.getElementById("close-devices-btn"),
  backGroupBtn: document.getElementById("back-group-btn"),
  selfAvatar: document.getElementById("self-avatar"),
  selfSub: document.getElementById("self-sub"),
  roomHost: document.getElementById("room-host"),
  joinHost: document.getElementById("join-host"),
  joinOnline: document.getElementById("join-online"),
  targetNote: document.getElementById("target-note"),
  sideQr: document.getElementById("side-qr"),
  sideUrl: document.getElementById("side-url"),
  sideCopyUrl: document.getElementById("side-copy-url"),
  sidePin: document.getElementById("side-pin"),
  transferList: document.getElementById("transfer-list"),
  transferEmpty: document.getElementById("transfer-empty"),
};

let ws = null;
let selfDevice = null;
let chatName = null;
let reconnectTimer = null;
/** 连续重连失败次数，用于指数退避（避免服务端短暂抖动时客户端高频重连放大掉线感） */
let reconnectAttempts = 0;
/** 页面被盖住、或打开系统文件选择器的时刻 */
let hiddenAt = 0;
let pickerOpenedAt = 0;
/** 页面被冻住或选择器打开后，回到前台时不要再信任旧套接字 */
let resumeNeedsFreshSocket = false;
/** 超过这个时间，冻住的手机页面可能仍显示 OPEN，但服务端已经断开 */
const STALE_SOCKET_MS = 3000;
/** 当前会话消息列表，用于一键复制 */
let chatLog = [];
/** 进行中的上传，离开聊天室时取消 */
const activeUploads = new Set();
/** 私信目标 { id, name }；null 表示群发 */
let sendTarget = null;
/** 最近一次 presence 的在线设备 */
let onlineUsers = [];
/** 上次渲染的设备列表签名：内容没变就不重绘，避免 presence 广播打断手机上的点击 */
let devicesSignature = "";
/** /api/info 的最近结果（记录保留时长、口令等），进入聊天室时加载 */
let roomInfo = null;
/** 本次会话的传输记录（右栏"传输"列表），新的在前 */
let transfers = [];
let transferSeq = 0;
const TRANSFER_LIMIT = 8;

// --- 本地存储（隐私模式下可能不可用） ---

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 忽略 */
  }
}

function storageRemove(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* 忽略 */
  }
}

/**
 * 浏览器持久化的设备密钥：重连 / 刷新后保持不变。只发给服务端，由服务端推导出公开的设备 ID；
 * 别人只能看到 ID，拿不到密钥，也就无法冒充本设备收取私信。
 */
function getDeviceKey() {
  let key = storageGet(DEVICE_KEY_KEY);
  if (key && /^[0-9a-f]{64}$/.test(key)) return key;
  // getRandomValues 在局域网 http（非安全上下文）下也可用
  const b = crypto.getRandomValues(new Uint8Array(32));
  key = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  storageSet(DEVICE_KEY_KEY, key);
  storageRemove(LEGACY_DEVICE_ID_KEY);
  return key;
}

const deviceKey = getDeviceKey();
/** 本设备 ID，由服务端 welcome 下发 */
let deviceId = null;

// --- 工具函数 ---

/** 从 User-Agent 推断平台，连接 WebSocket 时传给服务端 */
function detectPlatform() {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("android")) return "android";
  if (/iphone|ipad|ipod/.test(ua)) return "ios";
  if (ua.includes("windows")) return "windows";
  if (ua.includes("mac os") || ua.includes("macintosh")) return "macos";
  if (ua.includes("linux")) return "linux";
  return "unknown";
}

/** 手机布局：输入栏固定在底部，动态计算它的高度与软键盘偏移（窄窗口的桌面浏览器同样适用） */
let mobileViewportInited = false;

function initMobileViewportFix() {
  if (mobileViewportInited) return;

  const composer = document.querySelector(".composer");
  if (!composer) return;

  mobileViewportInited = true;

  const update = () => {
    if (!document.body.classList.contains("in-chat")) return;

    const h = composer.getBoundingClientRect().height;
    document.documentElement.style.setProperty("--composer-offset", `${Math.ceil(h + 12)}px`);

    let keyboardOffset = 0;
    if (window.visualViewport) {
      const vv = window.visualViewport;
      keyboardOffset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    }
    document.documentElement.style.setProperty("--keyboard-offset", `${keyboardOffset}px`);
  };

  update();
  window.addEventListener("resize", update);
  window.addEventListener("orientationchange", update);
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", update);
    window.visualViewport.addEventListener("scroll", update);
  }
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(update).observe(composer);
  }
}

/** 滚动时才显示滚动条（设备列表、输入框） */
function initAutoHideScrollbars() {
  const hideDelay = 900;
  const selectors = "#device-list, #message-input";

  document.querySelectorAll(selectors).forEach((el) => {
    let timer = null;

    const show = () => {
      el.classList.add("is-scrolling");
      clearTimeout(timer);
      timer = setTimeout(() => el.classList.remove("is-scrolling"), hideDelay);
    };

    el.addEventListener("scroll", show, { passive: true });
    el.addEventListener("wheel", show, { passive: true });
  });
}

function addJoinHint(id, text) {
  const card = document.querySelector(".join-card");
  if (!card || document.getElementById(id)) return;
  const hint = document.createElement("p");
  hint.id = id;
  hint.className = "browser-hint";
  hint.textContent = text;
  card.insertBefore(hint, card.querySelector(".room-chip"));
}

/** 按平台设置文案与默认值（html[data-platform]，Linux 下载方式也依赖它）；配色统一，跟随系统深浅色 */
function initPlatformUI() {
  const platform = detectPlatform();
  const ui = platformUI[platform] || platformUI.unknown;

  document.documentElement.dataset.platform = platform;

  if (els.platformBadge) els.platformBadge.textContent = `已识别为 ${ui.label} · 其他设备会看到这个名字`;
  els.joinHost.textContent = location.host;
  els.deviceName.placeholder = ui.namePlaceholder;

  if (platform === "ios") {
    let capable = document.querySelector('meta[name="apple-mobile-web-app-capable"]');
    if (!capable) {
      capable = document.createElement("meta");
      capable.name = "apple-mobile-web-app-capable";
      capable.content = "yes";
      document.head.appendChild(capable);
    }
  }

  if (isMobilePlatform()) {
    addJoinHint(
      "mobile-join-hint",
      `手机请扫 Hub 页「连接信息」里的二维码，或手动输入 ${joinHintAddress()}。`
    );
  }
}

/** 提示用的加入地址：通过局域网 IP 或公网域名打开时就是当前地址，本机回环地址时给出示例 */
function joinHintAddress() {
  const h = location.hostname;
  if (h === "localhost" || h === "::1" || h === "[::1]" || h.startsWith("127.")) {
    return "http://192.168.x.x:8787";
  }
  return location.origin;
}

function isMobilePlatform() {
  const p = document.documentElement.dataset.platform;
  return p === "android" || p === "ios";
}

/** 设备列表是否以底部面板形式出现（手机布局）；宽屏时它常驻左栏 */
function isMobileLayout() {
  return mobileLayout.matches;
}

function setDevicesPanel(open) {
  if (open && !isMobileLayout()) return;
  els.sidebar?.classList.toggle("open", open);
  els.sidebarBackdrop?.classList.toggle("visible", open);
}

function defaultDeviceName() {
  const platform = detectPlatform();
  return (platformUI[platform] || platformUI.unknown).defaultName;
}

function isInChat() {
  return document.body.classList.contains("in-chat");
}

function safeFileURL(fileId) {
  if (!fileId || !FILE_ID_RE.test(fileId)) return null;
  return `/api/files/${fileId}`;
}

async function fetchFileBlob(fileId) {
  const url = safeFileURL(fileId);
  if (!url) return null;
  const resp = await fetch(url);
  if (!resp.ok) return null;
  return resp.blob();
}

function formatTime(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isOpen() {
  return ws && ws.readyState === WebSocket.OPEN;
}

/** 更新连接状态；断线时禁用发送，避免消息"看似发出"实则丢失 */
function setConnected(online) {
  els.connStatus.textContent = online ? "已连接" : isInChat() ? "重连中…" : "未连接";
  els.connStatus.classList.toggle("online", online);
  els.connStatus.classList.toggle("offline", !online);
  els.sendBtn.disabled = !online;
  els.attachBtn.disabled = !online;
}

function formatRetention(sec) {
  if (!sec) return "";
  if (sec % 3600 === 0) return `${sec / 3600} 小时`;
  if (sec >= 60) return `${Math.round(sec / 60)} 分钟`;
  return `${sec} 秒`;
}

/** 头部副标题：群聊显示在线设备数与记录保留时长，私聊显示对方系统与 IP */
function renderChatMeta() {
  if (sendTarget) {
    const peer = onlineUsers.find((u) => u.id === sendTarget.id);
    els.chatMeta.textContent = peer
      ? `· ${platformUI[platformOf(peer.platform)].label} · ${peer.ip || "未知 IP"}`
      : "· 对方已离线";
    return;
  }
  const parts = [`${onlineUsers.length} 台设备在线`];
  const retention = formatRetention(roomInfo?.retentionSec);
  if (retention) parts.push(`记录保留 ${retention}`);
  els.chatMeta.textContent = `· ${parts.join(" · ")}`;
}

/** 渲染左侧在线设备列表（由 presence 消息驱动）；点击其他设备切换私信目标 */
function renderDevices(users) {
  onlineUsers = users;
  const peers = users.filter((u) => u.id !== deviceId).length;
  els.dmHint.classList.toggle("hidden", peers === 0);
  els.peerCount.classList.toggle("hidden", peers === 0);
  els.peerCount.textContent = String(peers);
  els.groupSub.textContent = `所有 ${users.length} 台设备`;

  const signature = JSON.stringify(users.map((u) => [u.id, u.name, u.ip, u.platform]));
  if (signature === devicesSignature) {
    renderTargetBar();
    return;
  }
  devicesSignature = signature;
  els.deviceList.innerHTML = "";
  els.onlineCount.textContent = String(users.length);

  const nameCount = {};
  users.forEach((user) => {
    const name = user.name || "匿名设备";
    nameCount[name] = (nameCount[name] || 0) + 1;
  });

  const nameIndex = {};

  users.forEach((user) => {
    let displayName = user.name || "匿名设备";
    if (nameCount[displayName] > 1) {
      nameIndex[displayName] = (nameIndex[displayName] || 0) + 1;
      displayName = `${displayName} #${nameIndex[displayName]}`;
    }

    const ip = user.ip || "未知 IP";
    const platformKey = platformOf(user.platform);
    const isSelf = user.id === deviceId;

    // 本机只展示；其他设备是按钮，点一下即私聊
    const li = document.createElement("li");
    const item = document.createElement(isSelf ? "div" : "button");
    item.className = "device-item";
    if (!isSelf) {
      item.type = "button";
      item.classList.add("selectable");
      item.dataset.deviceId = user.id;
      item.dataset.deviceName = displayName;
      item.title = "点击私聊此设备";
      item.classList.toggle("selected", sendTarget?.id === user.id);
    }
    item.innerHTML = `
      ${avatarHTML(platformKey, { presence: true })}
      <span class="device-text">
        <span class="device-name"><span class="device-name-text">${escapeHTML(displayName)}</span>${isSelf ? '<span class="self-chip">本机</span>' : ""}</span>
        <span class="device-sub mono">${escapeHTML(platformUI[platformKey].label)} · ${escapeHTML(ip)}</span>
      </span>
      ${isSelf ? "" : iconSVG("check-circle").replace('class="icon"', 'class="icon check-icon"')}
    `;
    li.appendChild(item);
    els.deviceList.appendChild(li);
  });

  renderTargetBar();
}

/** 设置 / 取消私信目标 */
function setSendTarget(target) {
  sendTarget = target;
  els.deviceList.querySelectorAll(".device-item.selectable").forEach((item) => {
    item.classList.toggle("selected", item.dataset.deviceId === target?.id);
  });
  renderTargetBar();
}

/** 按发送目标更新标题、输入区目标栏与私聊配色 */
function renderTargetBar() {
  const target = sendTarget;
  const online = !target || onlineUsers.some((u) => u.id === target.id);
  els.chatMain.classList.toggle("dm", !!target);
  els.groupItem.classList.toggle("selected", !target);
  els.dmBadge.classList.toggle("hidden", !target);
  els.dropTarget.textContent = target ? target.name : "群聊";
  els.chatTitle.textContent = target ? target.name : "群聊";
  els.targetName.textContent = target ? target.name : `群聊（${onlineUsers.length} 台）`;
  els.targetNote.classList.toggle("hidden", !target);
  els.targetClear.classList.toggle("hidden", !target);
  els.targetOffline.classList.toggle("hidden", online);
  els.targetBar.classList.toggle("offline", !online);
  els.messageInput.placeholder = target
    ? `私聊 ${target.name}`
    : isMobileLayout()
      ? "发到群聊"
      : "输入消息，可粘贴图片或把文件拖到这里";
  renderChatMeta();
}

/** 当前发送目标的 to 字段（群发返回 undefined） */
function currentRecipients() {
  return sendTarget ? [sendTarget.id] : undefined;
}

/** 防止聊天内容 XSS（用户昵称、文字消息） */
function escapeHTML(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeAttr(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll("'", "&#39;");
}

/** 将单条消息转为可复制的纯文本（文字 / 图片链接 / 文件名） */
function messageCopyText(msg) {
  const payload = msg.payload || {};
  if (payload.kind === "text") {
    return payload.content || "";
  }
  if (payload.kind === "image") {
    const url = safeFileURL(payload.fileId);
    return url ? `${location.origin}${url}` : "";
  }
  if (payload.kind === "file") {
    return payload.meta?.name || "";
  }
  return "";
}

/** 单条图片：优先复制图片本身，失败则复制链接 */
async function copyImageToClipboard(fileId) {
  const url = safeFileURL(fileId);
  if (!url) return false;

  const link = `${location.origin}${url}`;
  try {
    const blob = await fetchFileBlob(fileId);
    if (!blob) return copyToClipboard(link);
    const type = blob.type?.startsWith("image/") ? blob.type : "image/png";
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
      return true;
    }
  } catch {
    /* 降级为链接 */
  }
  return copyToClipboard(link);
}

async function copyTextOrAlert(text, emptyHint) {
  const trimmed = text?.trim() || "";
  if (!trimmed) {
    alert(emptyHint || "没有可复制的文字内容");
    return;
  }
  const ok = await copyToClipboard(trimmed);
  if (!ok) alert("复制失败，请检查浏览器权限");
  return ok;
}

async function copyToClipboard(text) {
  if (!text?.trim()) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function flashCopyBtn(btn, ok, okLabel = "已复制", failLabel = "失败") {
  if (!btn) return;
  // 带图标的按钮只换文字部分
  const label = btn.querySelector(".btn-label") || btn;
  const prev = label.textContent;
  label.textContent = ok ? okLabel : failLabel;
  btn.disabled = true;
  setTimeout(() => {
    label.textContent = prev;
    btn.disabled = false;
  }, 1600);
}

async function copyAllChat() {
  if (chatLog.length === 0) {
    alert("暂无聊天内容可复制");
    return;
  }
  const text = chatLog.map(messageCopyText).filter((line) => line.trim()).join("\n");
  const ok = await copyTextOrAlert(text, "暂无聊天内容可复制");
  if (ok) flashCopyBtn(els.copyChatBtn, true);
}

async function copyOneMessage(idx) {
  const msg = chatLog[idx];
  if (!msg) return;

  const payload = msg.payload || {};
  let ok = false;
  if (payload.kind === "image" && !canCopyImages()) {
    // http://局域网 IP 不是安全上下文，无法写入图片剪贴板：改为保存
    const btn = els.messages.querySelector(`.msg-copy-btn[data-msg-idx="${idx}"]`);
    await downloadFile(payload.fileId, payload.meta?.name || "image", btn);
    return;
  }
  if (payload.kind === "image") {
    ok = await copyImageToClipboard(payload.fileId);
    if (!ok) alert("图片复制失败，请检查权限或文件是否过期");
  } else {
    ok = await copyTextOrAlert(messageCopyText(msg), "该条没有可复制的文字内容");
  }

  if (ok) {
    const btn = els.messages.querySelector(`.msg-copy-btn[data-msg-idx="${idx}"]`);
    flashCopyBtn(btn, true);
  }
}

function canCopyImages() {
  return window.isSecureContext && !!navigator.clipboard?.write && typeof ClipboardItem !== "undefined";
}

/** 私信标签文字：自己发出显示接收者，收到显示"私聊给你" */
function privateLabel(msg, isSelf) {
  if (!msg.to?.length) return "";
  if (!isSelf) return "私聊给你";
  const names = (msg.recipients || []).map((d) => {
    const online = onlineUsers.find((u) => u.id === d.id);
    return d.name || online?.name || "未知设备";
  });
  return `私聊 → ${names.join("、") || "未知设备"}`;
}

/** 文件卡片内容：类型图标 + 文件名 + 大小（下载卡片与上传卡片共用） */
function fileRowHTML(name, sizeText, trailing = "") {
  return `${fileIconSVG(name)}
    <span class="file-info">
      <span class="file-name">${escapeHTML(name)}</span>
      <span class="file-size mono">${sizeText}</span>
    </span>${trailing}`;
}

/**
 * 将服务端投递的消息渲染到聊天区。
 * payload.kind: text | image | file
 */
function appendMessage(msg, isSelf) {
  const logIdx = chatLog.length;
  chatLog.push(msg);

  const wrapper = document.createElement("div");
  const privateTag = privateLabel(msg, isSelf);
  wrapper.className = `msg${isSelf ? " self" : ""}${privateTag ? " private" : ""}`;
  wrapper.dataset.msgIdx = String(logIdx);

  const fromName = msg.from?.name || "未知设备";
  const time = formatTime(msg.timestamp || Math.floor(Date.now() / 1000));

  let body = "";
  const payload = msg.payload || {};
  // 别人发的消息：点发送者名字或"私信我"即可私聊回复
  const replyable = !isSelf && msg.from?.id && msg.from.id !== deviceId;
  const replyAttrs = replyable
    ? ` data-reply-id="${escapeAttr(msg.from.id)}" data-reply-name="${escapeAttr(fromName)}" title="私聊回复 ${escapeAttr(fromName)}"`
    : "";
  const senderHTML = replyable
    ? `<span class="msg-sender reply"${replyAttrs}>${escapeHTML(fromName)}</span>`
    : `<span class="msg-sender">${escapeHTML(fromName)}</span>`;
  const saveInstead = payload.kind === "image" && !canCopyImages();
  const copyLabel = saveInstead ? "保存" : "复制";
  const copyTitle = saveInstead ? "保存图片" : "复制此条";

  if (payload.kind === "text") {
    body = `<div class="msg-bubble">${escapeHTML(payload.content || "")}</div>`;
  } else if (payload.kind === "image") {
    const imgUrl = safeFileURL(payload.fileId);
    body = imgUrl
      ? `<img class="msg-image" src="${escapeAttr(imgUrl)}" alt="图片" loading="lazy"
           data-file-id="${escapeAttr(payload.fileId)}" data-file-name="${escapeAttr(payload.meta?.name || "image")}" />`
      : `<div class="msg-bubble">[图片不可用]</div>`;
  } else if (payload.kind === "file") {
    const name = payload.meta?.name || "文件";
    const size = payload.meta?.size ? formatSize(payload.meta.size) : "";
    const fileUrl = safeFileURL(payload.fileId);
    body = fileUrl
      ? `<div class="msg-bubble file-bubble"><a class="file-card file-download" href="${escapeAttr(fileUrl)}" download="${escapeAttr(name)}"
           data-file-id="${escapeAttr(payload.fileId)}" data-file-name="${escapeAttr(name)}" title="下载 ${escapeAttr(name)}">${fileRowHTML(
             name,
             size,
             `<span class="download-btn" aria-hidden="true">${iconSVG("download")}</span>`
           )}</a></div>`
      : `<div class="msg-bubble">[文件不可用]</div>`;
  } else {
    body = `<div class="msg-bubble">[不支持的消息类型]</div>`;
  }

  // 自己的消息只显示时间；别人的消息带发送者名字与设备头像
  const metaParts = isSelf ? [time] : [senderHTML, time];
  wrapper.innerHTML = `
    ${isSelf ? "" : avatarHTML(msg.from?.platform, { size: "sm" })}
    <div class="msg-body">
      <div class="msg-meta">
        <span>${metaParts.join(" · ")}</span>
        ${privateTag ? `<span class="msg-private-tag${replyable ? " reply" : ""}"${replyAttrs}>${iconSVG("lock")}${escapeHTML(privateTag)}</span>` : ""}
        <button type="button" class="msg-copy-btn" data-msg-idx="${logIdx}" title="${copyTitle}">${copyLabel}</button>
      </div>
      ${body}
    </div>
  `;

  // 上传中的占位条目始终留在底部，新消息插在它们之前
  els.messages.insertBefore(wrapper, els.messages.querySelector(".upload-pending"));
  scrollToBottom();
}

function scrollToBottom() {
  els.messages.scrollTop = els.messages.scrollHeight;
}

/** Linux 桌面 fetch+Blob；移动端/其他平台用原生链接，立刻有系统响应 */
function needsBlobDownload() {
  return document.documentElement.dataset.platform === "linux";
}

/** 通过 fetch + Blob 下载（Linux/dwm 下比 <a download> 可靠） */
async function downloadFile(fileId, fileName, triggerEl) {
  const url = safeFileURL(fileId);
  if (!url) return;

  if (triggerEl) {
    triggerEl.classList.add("is-downloading");
    triggerEl.setAttribute("aria-busy", "true");
  }

  try {
    const blob = await fetchFileBlob(fileId);
    if (!blob) {
      alert("下载失败，文件可能已过期");
      return;
    }
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = fileName || "download";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  } catch (err) {
    alert(`下载失败：${err.message}`);
  } finally {
    if (triggerEl) {
      triggerEl.classList.remove("is-downloading");
      triggerEl.removeAttribute("aria-busy");
    }
  }
}

// --- WebSocket ---

/** 建立 WebSocket；断线后在聊天页内自动重连 */
function connect(name) {
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }

  const platform = detectPlatform();
  const params = new URLSearchParams({ name, platform, key: deviceKey });
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${protocol}://${location.host}/ws?${params}`);

  const socket = ws;
  ws.onopen = () => {
    if (socket !== ws) return;
    setConnected(true);
    reconnectAttempts = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    ws = null;
    setConnected(false);
    if (!isInChat() || !chatName) return;
    // 指数退避 + 抖动：避免服务端短暂抖动时客户端高频重连、反复被踢，放大掉线感
    const backoff = Math.min(1000 * 2 ** reconnectAttempts, 15000);
    const delay = backoff + Math.random() * 500;
    reconnectAttempts++;
    reconnectTimer = setTimeout(async () => {
      if (!isInChat() || !chatName) return;
      // 握手被 401 拒绝时浏览器只给出 1006：查一下是否需要口令（Hub 重启后会话失效）
      const info = await loadConnectionInfo().catch(() => null);
      if (ws || !isInChat() || chatName !== name) return;
      if (info?.pinRequired && !info.authorized) {
        leaveChat();
        showPinRow(true);
        alert("需要重新输入房间口令");
        return;
      }
      connect(chatName);
    }, delay);
  };

  ws.onerror = () => {
    if (socket !== ws) return;
    setConnected(false);
  };

  ws.onmessage = (event) => {
    if (socket !== ws) return;
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      return;
    }

    if (data.type === "presence") {
      renderDevices(data.users || []);
      return;
    }

    if (data.type === "welcome") {
      selfDevice = data.device || null;
      deviceId = selfDevice?.id || null;
      renderSelf();
      return;
    }

    if (data.type === "history") {
      // 保留正在上传的进度卡片（重连时上传仍在继续）
      els.messages.querySelectorAll(".msg:not(.upload-pending)").forEach((el) => el.remove());
      chatLog = [];
      (data.messages || []).forEach((msg) => {
        const isSelf = selfDevice && msg.from?.id === selfDevice.id;
        appendMessage(msg, isSelf);
      });
      return;
    }

    if (data.type === "message") {
      const isSelf = selfDevice && data.from?.id === selfDevice.id;
      appendMessage(data, isSelf);
      const kind = data.payload?.kind;
      if (!isSelf && (kind === "file" || kind === "image")) {
        addTransfer({
          name: data.payload.meta?.name || (kind === "image" ? "图片" : "文件"),
          state: "done",
          label: "已接收",
          pct: 100,
          detail: `${data.payload.meta?.size ? `${formatSize(data.payload.meta.size)} · ` : ""}来自 ${data.from?.name || "未知设备"}`,
        });
      }
    }
  };
}

/** 锁屏或系统文件选择器盖住页面时，浏览器会冻住标签。
 *  套接字可能已经断了，readyState 却仍是 OPEN。force 时换一条新连接。 */
function reconnectIfStale(force = false) {
  if (!isInChat() || !chatName) return;
  if (ws && ws.readyState === WebSocket.CONNECTING && !force) return;
  if (isOpen() && !force) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempts = 0;
  connect(chatName);
}

function notePageSuspended() {
  resumeNeedsFreshSocket = true;
  if (!hiddenAt) hiddenAt = Date.now();
}

/** 从后台或系统选择器回到页面：必要时换一条新连接 */
function resumeSocket() {
  if (!isInChat() || !chatName) return;
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  const force = resumeNeedsFreshSocket || away > STALE_SOCKET_MS;
  resumeNeedsFreshSocket = false;
  hiddenAt = 0;
  reconnectIfStale(force);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    notePageSuspended();
    return;
  }
  resumeSocket();
});
window.addEventListener("pageshow", () => resumeSocket());
window.addEventListener("focus", () => {
  if (pickerOpenedAt || resumeNeedsFreshSocket) resumeSocket();
});

/** 发送聊天消息；to 为空表示群发。未连接时返回 false */
function sendWS(payload, to) {
  if (!isOpen()) return false;
  const msg = { type: "message", payload };
  if (to?.length) msg.to = to;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    return false;
  }
  return true;
}

async function sendText() {
  const text = els.messageInput.value.trim();
  if (!text) return;
  // 只有真正发出去才清空输入框，断线时保留草稿
  if (sendWS({ kind: "text", content: text }, currentRecipients())) {
    els.messageInput.value = "";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 超时后保留当前文件和批次，等待用户重试或取消。
async function waitForUploadSocket(card, signal) {
  while (!isOpen()) {
    signal.throwIfAborted();
    card.waiting(false);
    reconnectIfStale();
    const deadline = Date.now() + 30000;
    while (!isOpen() && Date.now() < deadline) {
      signal.throwIfAborted();
      await sleep(250);
    }
    signal.throwIfAborted();
    if (isOpen()) break;
    card.waiting(true);
    await new Promise((resolve) => {
      function finish() {
        card.retryBtn.removeEventListener("click", finish);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      card.retryBtn.addEventListener("click", finish);
      signal.addEventListener("abort", finish);
    });
    signal.throwIfAborted();
    if (!isOpen()) reconnectIfStale(true);
  }
  signal.throwIfAborted();
  card.retryBtn.classList.add("hidden");
}

class UploadError extends Error {
  constructor(message, { retryable = false, status = 0 } = {}) {
    super(message);
    this.retryable = retryable;
    this.status = status;
  }
}

/**
 * XMLHttpRequest 封装：fetch 不支持上传进度。
 * 返回 { status, data }；网络错误抛出可重试的 UploadError。
 */
function xhrRequest(method, url, { body, json, onUploadProgress, signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    if (json !== undefined) xhr.setRequestHeader("Content-Type", "application/json");
    if (onUploadProgress) xhr.upload.onprogress = (e) => onUploadProgress(e.loaded);

    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => signal?.removeEventListener("abort", onAbort);

    xhr.onload = () => {
      done();
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = xhr.responseText;
      }
      resolve({ status: xhr.status, data });
    };
    xhr.onerror = () => {
      done();
      reject(new UploadError("网络中断", { retryable: true }));
    };
    xhr.onabort = () => {
      done();
      reject(new DOMException("已取消", "AbortError"));
    };
    xhr.send(json !== undefined ? JSON.stringify(json) : body);
  });
}

function httpError(res, fallback) {
  const detail = typeof res.data === "string" ? res.data.trim().slice(0, 200) : "";
  if (res.status === 401) return new UploadError("需要房间口令，请刷新页面重新进入", { status: 401 });
  // 5xx / 400（分片中途断开）可重试；413、404 等不可重试
  const retryable = res.status >= 500 || res.status === 400 || res.status === 0;
  return new UploadError(`${fallback} (HTTP ${res.status})${detail ? `：${detail}` : ""}`, {
    retryable,
    status: res.status,
  });
}

/** 创建或恢复上传会话，返回 { uploadId, offset, chunkSize, file? } */
async function openUploadSession(file, storeKey, signal) {
  const savedId = storageGet(storeKey);
  if (savedId && FILE_ID_RE.test(savedId)) {
    const res = await xhrRequest("GET", `/api/uploads/${savedId}`, { signal });
    if (res.status === 200 && res.data?.uploadId) return res.data;
    storageRemove(storeKey); // 已过期或被清理，重新开始
  }

  const res = await xhrRequest("POST", "/api/uploads", {
    json: { name: file.name, size: file.size, mime: file.type },
    signal,
  });
  if (res.status !== 201) throw httpError(res, "创建上传失败");
  if (!res.data.file) storageSet(storeKey, res.data.uploadId);
  return res.data;
}

/**
 * 断点续传：按分片 PUT，网络中断后指数退避并向服务端查询 offset 继续。
 * 刷新页面后重新选择同一文件，会从上次的进度继续。
 * onProgress(uploadedBytes)；返回 { fileId, name, size, mime }。
 */
async function uploadResumable(file, onProgress, signal) {
  const storeKey = `${UPLOAD_KEY_PREFIX}${file.name}|${file.size}|${file.lastModified}`;
  let session = await openUploadSession(file, storeKey, signal);
  const { uploadId, chunkSize } = session;
  let offset = session.offset || 0;
  let failures = 0;

  try {
    while (!session.file) {
      onProgress(offset);
      const end = Math.min(offset + chunkSize, file.size);
      try {
        const res = await xhrRequest("PUT", `/api/uploads/${uploadId}?offset=${offset}`, {
          body: file.slice(offset, end),
          onUploadProgress: (loaded) => onProgress(offset + loaded),
          signal,
        });
        if (res.status === 200 || res.status === 409) {
          // 409：服务端进度与本地不一致，以服务端为准
          session = res.data;
          offset = session.offset;
          if (res.status === 200) failures = 0;
          continue;
        }
        throw httpError(res, "上传失败");
      } catch (err) {
        if (err.name === "AbortError" || !err.retryable) throw err;
        failures++;
        if (failures > UPLOAD_MAX_RETRIES) throw new UploadError(`${err.message}，重试 ${UPLOAD_MAX_RETRIES} 次后放弃`);
        onProgress(offset, `网络中断，${Math.min(2 ** (failures - 1), 30)}s 后重试（${failures}/${UPLOAD_MAX_RETRIES}）`);
        await sleep(Math.min(1000 * 2 ** (failures - 1), 30000));
        if (signal.aborted) throw new DOMException("已取消", "AbortError");
        // 断线期间可能已写入部分数据：向服务端确认实际进度
        const state = await xhrRequest("GET", `/api/uploads/${uploadId}`, { signal }).catch((e) => {
          if (e.name === "AbortError") throw e;
          return null;
        });
        if (state?.status === 200) {
          session = state.data;
          offset = session.offset;
        } else if (state && state.status !== 0) {
          throw httpError(state, "上传会话已失效");
        }
      }
    }
  } catch (err) {
    if (err.name === "AbortError") {
      storageRemove(storeKey);
      xhrRequest("DELETE", `/api/uploads/${uploadId}`).catch(() => {});
    } else if (!err.retryable && err.status && err.status !== 401) {
      // 会话失效、超过上限等：丢弃续传记录；多次重试失败或需口令时保留，之后可续传
      storageRemove(storeKey);
    }
    throw err;
  }

  storageRemove(storeKey);
  onProgress(file.size);
  return session.file;
}

/** 聊天区中的"上传中"占位条目 */
function createUploadCard(file, targetName) {
  const el = document.createElement("div");
  el.className = `msg self upload-pending${targetName ? " private" : ""}`;
  el.innerHTML = `
    <div class="msg-body">
      <div class="msg-meta"><span>上传中</span>${targetName ? `<span class="msg-private-tag">${iconSVG("lock")}私聊 → ${escapeHTML(targetName)}</span>` : ""}</div>
      <div class="msg-bubble upload-card">
        <div class="file-card">${fileRowHTML(
          file.name,
          `<span class="upload-bytes">0 B / ${formatSize(file.size)}</span>`,
          `<button type="button" class="icon-btn upload-cancel" title="取消上传" aria-label="取消上传">${iconSVG("x")}</button>`
        )}</div>
        <div class="upload-progress"><div class="upload-progress-bar"></div></div>
        <div class="upload-status mono">
          <span class="upload-text">准备中…</span>
          <span class="upload-eta"></span>
          <button type="button" class="btn btn-primary upload-retry hidden">重试</button>
        </div>
      </div>
    </div>`;
  els.messages.appendChild(el);
  scrollToBottom();

  const card = el.querySelector(".upload-card");
  const bar = el.querySelector(".upload-progress-bar");
  const bytesEl = el.querySelector(".upload-bytes");
  const text = el.querySelector(".upload-text");
  const eta = el.querySelector(".upload-eta");
  const transfer = addTransfer({ name: file.name, state: "up", label: "准备中", pct: 0, detail: formatSize(file.size) });
  let lastBytes = 0;
  let lastTime = performance.now();
  let speed = 0;

  return {
    el,
    transfer,
    cancelBtn: el.querySelector(".upload-cancel"),
    retryBtn: el.querySelector(".upload-retry"),
    waiting(timedOut) {
      const label = timedOut ? "连接超时，文件已保留" : "正在恢复连接…";
      this.retryBtn.classList.toggle("hidden", !timedOut);
      text.textContent = label;
      eta.textContent = "";
      updateTransfer(transfer, { state: "retry", label, detail: file.name });
    },
    update(bytes, note) {
      const pct = file.size ? Math.min(100, (bytes / file.size) * 100) : 100;
      bar.style.width = `${pct.toFixed(1)}%`;
      const now = performance.now();
      if (now - lastTime >= 500) {
        speed = ((bytes - lastBytes) / (now - lastTime)) * 1000;
        lastBytes = bytes;
        lastTime = now;
      }
      const sizes = `${formatSize(bytes)} / ${formatSize(file.size)}`;
      const speedText = speed > 0 ? `${formatSize(speed)}/s` : "";
      const remaining = speed > 0 ? Math.ceil((file.size - bytes) / speed) : 0;
      bytesEl.textContent = sizes;
      card.classList.toggle("retrying", !!note);
      text.textContent = note || [`${pct.toFixed(0)}%`, speedText].filter(Boolean).join(" · ");
      eta.textContent = !note && remaining > 0 ? `剩余约 ${formatDuration(remaining)}` : "";
      updateTransfer(transfer, {
        state: note ? "retry" : "up",
        label: note ? `重试中 ${pct.toFixed(0)}%` : `上传中 ${pct.toFixed(0)}%`,
        pct,
        detail: note || [sizes, speedText].filter(Boolean).join(" · "),
      });
    },
    remove() {
      el.remove();
    },
  };
}

function formatDuration(sec) {
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
}

// --- 传输列表（宽屏右栏） ---

const TRANSFER_ICONS = { up: "up", retry: "pause", done: "check", failed: "alert", canceled: "x" };

function addTransfer(entry) {
  const t = { id: ++transferSeq, ...entry };
  transfers.unshift(t);
  // 超出上限时丢弃最旧的已结束记录；进行中的保留
  while (transfers.length > TRANSFER_LIMIT) {
    const idx = transfers.findLastIndex((x) => x.state !== "up" && x.state !== "retry");
    if (idx < 0) break;
    transfers.splice(idx, 1);
  }
  renderTransfers();
  return t;
}

function updateTransfer(t, changes) {
  Object.assign(t, changes);
  renderTransfers();
}

function renderTransfers() {
  els.transferEmpty.classList.toggle("hidden", transfers.length > 0);
  els.transferList.innerHTML = transfers
    .map(
      (t) => `<li class="transfer-item ${t.state}">
        <div class="transfer-row">
          <span class="transfer-icon">${iconSVG(TRANSFER_ICONS[t.state] || "up")}</span>
          <span class="transfer-name" title="${escapeAttr(t.name)}">${escapeHTML(t.name)}</span>
          <span class="transfer-state mono">${escapeHTML(t.label)}</span>
        </div>
        <div class="transfer-bar"><span style="width: ${Number(t.pct).toFixed(1)}%"></span></div>
        <div class="transfer-detail mono">${escapeHTML(t.detail || "")}</div>
      </li>`
    )
    .join("");
}

/**
 * 文件/图片发送流程：分片上传到 Hub（可断点续传），再通过 WebSocket 投递 fileId。
 * 其他设备收到消息后，从 /api/files/{id} 下载。
 */
async function uploadAndSend(file) {
  if (!isInChat()) return; // 已离开聊天室：批量上传的剩余文件直接跳过
  // 目标在上传开始时确定，上传过程中切换目标不影响本文件
  const to = currentRecipients();
  const targetName = sendTarget?.name;
  const card = createUploadCard(file, targetName);
  const controller = new AbortController();
  card.cancelBtn.addEventListener("click", () => controller.abort(), { once: true });
  activeUploads.add(controller);

  const { signal } = controller;
  try {
    await waitForUploadSocket(card, signal);
    signal.throwIfAborted();
    card.update(0);
    const result = await uploadResumable(file, (bytes, note) => card.update(bytes, note), signal);
    signal.throwIfAborted();
    const payload = {
      kind: result.mime?.startsWith("image/") ? "image" : "file",
      fileId: result.fileId,
      meta: {
        name: result.name,
        size: result.size,
        mime: result.mime,
      },
    };
    // 上传已完成时只重试发送文件引用，避免重复上传。
    while (!sendWS(payload, to)) {
      if (isOpen()) reconnectIfStale(true);
      await waitForUploadSocket(card, signal);
      signal.throwIfAborted();
    }
    updateTransfer(card.transfer, {
      state: "done",
      label: "已发送",
      pct: 100,
      detail: `${formatSize(file.size)}${targetName ? ` · 私聊 ${targetName}` : ""}`,
    });
  } catch (err) {
    const canceled = err.name === "AbortError";
    updateTransfer(card.transfer, {
      state: canceled ? "canceled" : "failed",
      label: canceled ? "已取消" : "失败",
      detail: canceled ? formatSize(file.size) : err.message,
    });
    if (!canceled) alert(`「${file.name}」上传失败：${err.message}`);
    return;
  } finally {
    activeUploads.delete(controller);
    card.remove();
  }
}

// --- 连接信息 / 二维码 ---

async function loadConnectionInfo() {
  const resp = await fetch("/api/info", { cache: "no-store" });
  if (!resp.ok) return null;
  return resp.json();
}

function isLANIPv4Host(host) {
  const h = String(host).toLowerCase();
  return /^192\.168\.\d{1,3}\.\d{1,3}$/.test(h) || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** 加入地址：优先当前页已是局域网 IP，否则用服务端 joinUrl；保留服务端附带的口令 fragment */
function pickJoinURL(info) {
  if (isLANIPv4Host(location.hostname)) {
    const hash = info.joinUrl?.includes("#") ? info.joinUrl.slice(info.joinUrl.indexOf("#")) : "";
    return `${location.origin}/${hash}`;
  }
  return info.joinUrl || location.href;
}

/** 展示加入地址与二维码 */
async function showInfoDialog() {
  const info = await loadConnectionInfo();
  if (!info) {
    alert("无法获取连接信息");
    return;
  }

  els.urlList.innerHTML = "";

  const joinUrl = pickJoinURL(info);
  const ts = Date.now();

  (info.urls || []).forEach((url) => {
    const div = document.createElement("div");
    div.className = "url-item";
    div.innerHTML = `<strong>局域网地址</strong>${escapeHTML(url)}`;
    els.urlList.appendChild(div);
  });

  if (els.qrJoin && joinUrl) {
    els.qrJoin.src = `/api/qrcode?url=${encodeURIComponent(joinUrl)}&t=${ts}`;
    if (els.qrJoinUrl) els.qrJoinUrl.textContent = joinUrl;
  }

  els.infoDialog.showModal();
}

/** 宽屏右栏：常驻的加入二维码与地址。显示的地址去掉口令 fragment，二维码里保留 */
function renderSidePanel(info) {
  const joinUrl = pickJoinURL(info);
  const plainUrl = joinUrl.split("#")[0].replace(/\/$/, "");
  els.sideQr.src = `/api/qrcode?url=${encodeURIComponent(joinUrl)}&t=${Date.now()}`;
  els.sideUrl.textContent = plainUrl;
  els.sideUrl.title = plainUrl;
  els.sidePin.classList.toggle("hidden", !info.pinRequired);
}

/** 进入聊天室后加载房间信息：记录保留时长、右栏二维码、左栏地址 */
async function loadRoomInfo() {
  const info = await loadConnectionInfo().catch(() => null);
  if (!info || !isInChat()) return;
  roomInfo = info;
  renderSidePanel(info);
  renderChatMeta();
}

/** 左栏底部的本机信息 */
function renderSelf() {
  const platform = selfDevice?.platform || detectPlatform();
  els.selfAvatar.outerHTML = avatarHTML(platform).replace('class="avatar', 'id="self-avatar" class="avatar');
  els.selfAvatar = document.getElementById("self-avatar");
  els.selfLabel.textContent = selfDevice?.name || chatName || "";
  els.selfSub.textContent = `本机 · ${selfDevice?.ip || location.hostname}`;
}

// --- 页面流程 ---

function enterChat(name) {
  chatName = name;
  storageSet(STORAGE_KEY, name);
  document.body.classList.add("in-chat");
  document.documentElement.classList.add("in-chat");
  els.joinScreen.classList.add("hidden");
  els.chatScreen.classList.remove("hidden");
  els.roomHost.textContent = location.host;
  renderSelf();
  renderTargetBar();
  setConnected(false);
  setDevicesPanel(false);
  initMobileViewportFix();
  loadRoomInfo();
  connect(name);
}

function leaveChat() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  chatName = null;
  selfDevice = null;
  hiddenAt = 0;
  pickerOpenedAt = 0;
  resumeNeedsFreshSocket = false;
  chatLog = [];
  setSendTarget(null);
  devicesSignature = "";
  activeUploads.forEach((c) => c.abort());
  transfers = [];
  renderTransfers();
  document.body.classList.remove("in-chat");
  document.documentElement.classList.remove("in-chat");
  document.documentElement.style.removeProperty("--composer-offset");
  document.documentElement.style.removeProperty("--keyboard-offset");
  setDevicesPanel(false);
  els.chatScreen.classList.add("hidden");
  els.joinScreen.classList.remove("hidden");
  els.messages.innerHTML = "";
}

/** 输入框粘贴剪贴板图片时直接上传发送 */
async function handleComposerPaste(e) {
  const cd = e.clipboardData;
  if (!cd) return;

  const imageFiles = [];
  for (const item of cd.items) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) imageFiles.push(file);
  }
  if (imageFiles.length === 0) return;

  e.preventDefault();
  for (let i = 0; i < imageFiles.length; i++) {
    let file = imageFiles[i];
    if (!file.name) {
      const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg");
      file = new File([file], `paste-${Date.now()}-${i}.${ext}`, { type: file.type });
    }
    await uploadAndSend(file);
  }
}

// --- 事件绑定 ---

els.joinBtn.addEventListener("click", async () => {
  const name = els.deviceName.value.trim() || defaultDeviceName();
  if (!els.pinRow.classList.contains("hidden")) {
    els.joinBtn.disabled = true;
    const result = await submitPIN(els.pinInput.value.trim());
    els.joinBtn.disabled = false;
    if (!result.ok) {
      alert(result.message);
      els.pinInput.focus();
      return;
    }
    showPinRow(false);
  }
  enterChat(name);
});

els.pinInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") els.joinBtn.click();
});
els.deviceName.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  if (els.pinRow.classList.contains("hidden")) els.joinBtn.click();
  else els.pinInput.focus();
});

els.deviceList.addEventListener("click", (e) => {
  const li = e.target.closest(".device-item.selectable");
  if (!li) return;
  const same = sendTarget?.id === li.dataset.deviceId;
  setSendTarget(same ? null : { id: li.dataset.deviceId, name: li.dataset.deviceName });
  setDevicesPanel(false);
  if (!same) els.messageInput.focus();
});
els.targetClear.addEventListener("click", () => setSendTarget(null));
els.backGroupBtn.addEventListener("click", () => setSendTarget(null));
els.groupItem.addEventListener("click", () => {
  setSendTarget(null);
  setDevicesPanel(false);
});
els.closeDevicesBtn.addEventListener("click", () => setDevicesPanel(false));
els.sideCopyUrl.addEventListener("click", async () => {
  const ok = await copyToClipboard(els.sideUrl.textContent);
  els.sideCopyUrl.title = ok ? "已复制" : "复制失败";
  setTimeout(() => (els.sideCopyUrl.title = "复制地址"), 1600);
});
// 窗口在手机 / 桌面布局间切换：收起底部面板，更新输入框提示
mobileLayout.addEventListener("change", () => {
  setDevicesPanel(false);
  if (isInChat()) renderTargetBar();
});

for (const btn of [els.showInfoBtn, els.infoPanelBtn]) {
  btn?.addEventListener("click", showInfoDialog);
}
els.closeInfoBtn.addEventListener("click", () => els.infoDialog.close());
els.leaveBtn.addEventListener("click", leaveChat);

els.toggleDevicesBtn?.addEventListener("click", () => {
  setDevicesPanel(!els.sidebar?.classList.contains("open"));
});
els.sidebarBackdrop?.addEventListener("click", () => setDevicesPanel(false));

els.messages.addEventListener("click", (e) => {
  const copyBtn = e.target.closest(".msg-copy-btn");
  if (copyBtn) {
    e.preventDefault();
    copyOneMessage(Number(copyBtn.dataset.msgIdx));
    return;
  }

  const reply = e.target.closest("[data-reply-id]");
  if (reply) {
    setSendTarget({ id: reply.dataset.replyId, name: reply.dataset.replyName });
    els.messageInput.focus();
    return;
  }

  const img = e.target.closest(".msg-image");
  if (img) {
    openImageViewer(img);
    return;
  }

  const link = e.target.closest(".file-download");
  if (!link || link.classList.contains("is-downloading")) return;
  if (!needsBlobDownload()) return; // 移动端：交给原生 <a download>，立即响应
  e.preventDefault();
  downloadFile(link.dataset.fileId, link.dataset.fileName, link);
});

els.copyChatBtn?.addEventListener("click", copyAllChat);

els.sendBtn.addEventListener("click", sendText);
els.messageInput.addEventListener("paste", handleComposerPaste);
els.messageInput.addEventListener("keydown", (e) => {
  // Enter 发送，Shift+Enter 换行
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendText();
  }
});

/** 选择器关闭后先恢复连接，再上传；取消选择时也要把可能冻住的套接字换掉 */
function finishPickingFiles() {
  const opened = pickerOpenedAt > 0;
  pickerOpenedAt = 0;
  if (!opened) return;
  const connecting = ws && ws.readyState === WebSocket.CONNECTING;
  // 回到前台时 visibility/focus 可能已经开始重连，避免连着重连两次
  if (resumeNeedsFreshSocket || (!isOpen() && !connecting)) resumeSocket();
}

// 📎 按钮触发 file input。系统选择器会冻住这个页面。
els.attachBtn.addEventListener("click", () => {
  pickerOpenedAt = Date.now();
  notePageSuspended();
  els.fileInput.click();
});
els.fileInput.addEventListener("change", async () => {
  const files = [...(els.fileInput.files || [])];
  els.fileInput.value = ""; // 允许重复选择同一文件
  finishPickingFiles();
  for (const file of files) {
    await uploadAndSend(file);
  }
});
els.fileInput.addEventListener("cancel", () => {
  finishPickingFiles();
});

// --- 拖拽上传 ---

let dragDepth = 0;

function isFileDrag(e) {
  return [...(e.dataTransfer?.types || [])].includes("Files");
}

els.chatMain.addEventListener("dragenter", (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth++; // 子元素间移动会触发成对的 enter/leave，用计数避免闪烁
  els.dropOverlay.classList.remove("hidden");
});
els.chatMain.addEventListener("dragover", (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = isOpen() ? "copy" : "none";
});
els.chatMain.addEventListener("dragleave", () => {
  if (dragDepth === 0) return;
  dragDepth--;
  if (dragDepth === 0) els.dropOverlay.classList.add("hidden");
});
els.chatMain.addEventListener("drop", async (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.classList.add("hidden");
  // entry 必须在 drop 事件同步阶段取出，await 之后 dataTransfer 会被清空
  const entries = [...(e.dataTransfer.items || [])]
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.());
  if (!entries.length || !entries.every(Boolean)) {
    // 不支持 FileSystem Entry API 的浏览器：文件夹会表现为 0B 文件，只能照常上传
    for (const file of [...e.dataTransfer.files]) await uploadAndSend(file);
    return;
  }
  for (const entry of entries) {
    let file;
    try {
      file = entry.isDirectory ? await zipDirectory(entry) : await entryFile(entry);
    } catch (err) {
      alert(`「${entry.name}」读取失败：${err.message}`);
      continue;
    }
    if (file) await uploadAndSend(file);
  }
});

function entryFile(entry) {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

// 递归列出目录下的所有文件，返回 [{ path, file }]，path 相对于 base
async function listDirectory(dir, base) {
  const reader = dir.createReader();
  const children = [];
  // readEntries 每次最多返回一批（Chrome 为 100 条），需循环读到空为止
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    children.push(...batch);
  }
  const out = [];
  for (const child of children) {
    const path = `${base}/${child.name}`;
    if (child.isFile) out.push({ path, file: await entryFile(child) });
    else if (child.isDirectory) out.push(...(await listDirectory(child, path)));
  }
  return out;
}

// 拖入文件夹时 dataTransfer.files 只给出一个 0B 的占位项，这里打包成一个 zip 整体发送
async function zipDirectory(dir) {
  const items = await listDirectory(dir, dir.name);
  if (!items.length) {
    alert(`文件夹「${dir.name}」是空的。`);
    return null;
  }
  const zip = new JSZip();
  for (const { path, file } of items) zip.file(path, file, { date: new Date(file.lastModified) });
  const hint = els.dropOverlay.firstElementChild;
  const saved = [...hint.childNodes];
  hint.textContent = `正在打包「${dir.name}」…`;
  els.dropOverlay.classList.remove("hidden");
  try {
    // 仅存储不压缩：局域网传输瓶颈不在带宽，压缩只会拖慢打包
    const blob = await zip.generateAsync({ type: "blob", compression: "STORE" });
    return new File([blob], `${dir.name}.zip`, { type: "application/zip" });
  } finally {
    els.dropOverlay.classList.add("hidden");
    hint.replaceChildren(...saved);
  }
}

// --- 图片预览 ---

function openImageViewer(img) {
  els.imageViewerImg.src = img.src;
  els.imageViewerDownload.dataset.fileId = img.dataset.fileId || "";
  els.imageViewerDownload.dataset.fileName = img.dataset.fileName || "image";
  els.imageViewer.showModal();
}

els.imageViewerClose.addEventListener("click", () => els.imageViewer.close());
els.imageViewerDownload.addEventListener("click", () => {
  const { fileId, fileName } = els.imageViewerDownload.dataset;
  downloadFile(fileId, fileName, els.imageViewerDownload);
});
// 点击图片以外的区域关闭（Esc 由 <dialog> 原生处理）
els.imageViewer.addEventListener("click", (e) => {
  if (e.target === els.imageViewer) els.imageViewer.close();
});
els.imageViewer.addEventListener("close", () => {
  els.imageViewerImg.removeAttribute("src");
});

// --- 房间口令 ---

function showPinRow(show) {
  els.pinRow.classList.toggle("hidden", !show);
  if (show) els.pinInput.value = "";
}

/** 提交口令，成功后服务端下发会话 cookie */
async function submitPIN(pin) {
  if (!pin) return { ok: false, message: "请输入房间口令" };
  try {
    const resp = await fetch("/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    });
    if (resp.ok) return { ok: true };
    if (resp.status === 429) return { ok: false, message: "尝试次数过多，请 1 分钟后再试" };
    return { ok: false, message: "口令错误" };
  } catch (err) {
    return { ok: false, message: `无法连接 Hub：${err.message}` };
  }
}

/** 扫码链接里的 #pin=xxx 自动认证，然后从地址栏移除 */
async function consumePINFromHash() {
  const m = location.hash.match(/(?:^#|&)pin=([^&]*)/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  await submitPIN(decodeURIComponent(m[1]));
}

// --- 初始化 ---

initPlatformUI();
initAutoHideScrollbars();

const savedName = storageGet(STORAGE_KEY);
els.deviceName.value = savedName || defaultDeviceName();

(async () => {
  await consumePINFromHash();
  const info = await loadConnectionInfo().catch(() => null);
  const needPIN = !!(info?.pinRequired && !info.authorized);
  showPinRow(needPIN);
  if (info?.clientCount) els.joinOnline.textContent = `${info.clientCount} 台在线`;

  // 带 ?auto=1 时跳过进入页（方便手机扫码后直接进聊天）
  if (location.search.includes("auto=1") && savedName && !needPIN) {
    enterChat(savedName);
  }
})();
