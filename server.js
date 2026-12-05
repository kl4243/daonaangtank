/**
 * 动荡坦克线上版本 v1.0 正式版本 · 联机服务器
 * ------------------------------------------------------------------
 * 纯 Node.js 实现（零第三方依赖）：
 *   1. 静态文件服务（托管游戏 HTML）
 *   2. GET /api/announcement  —— 版本公告
 *   3. GET /api/status        —— 服务器 / 房间状态
 *   4. WebSocket 联机         —— 房间系统 + 状态中继
 *
 * 房间协议（客户端 <-> 服务器 JSON 消息）：
 *   客户端 -> 服务器：
 *     { t:'create', mode, aiFill, name }            创建房间（返回 4 位房间号）
 *     { t:'join', room, name, seat }                加入房间
 *     { t:'leave' }                                 离开房间
 *     { t:'ready', ready }                          准备状态
 *     { t:'start' }                                 房主开始游戏
 *     { t:'input', seat, up,down,left,right,fire,angle }  玩家输入（转发给房主）
 *     { t:'snapshot', state }                       房主广播游戏状态快照
 *     { t:'event', ev }                             游戏事件（击杀/爆炸等）
 *     { t:'next' }                                  房主请求下一局
 *   服务器 -> 客户端：
 *     { t:'created', room, seat, host:true }        创建成功
 *     { t:'joined', room, seat, players, host:false } 加入成功
 *     { t:'players', players, host }                房间玩家列表更新
 *     { t:'start', mode, aiFill, seed, seats }      游戏开始（含各座位玩家）
 *     { t:'input', seat, ... }                      某座位输入（发给房主）
 *     { t:'snapshot', state }                       游戏状态快照（发给客户端）
 *     { t:'event', ev }                             游戏事件
 *     { t:'next' }                                  下一局
 *     { t:'error', msg }                            错误
 *     { t:'kicked' }                                被踢/房间关闭
 *
 * 启动： node server.js
 * 访问： http://localhost:8080/动荡坦克线上版本v1.0正式版本.html
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const GAME_FILE = '动荡坦克线上版本v1.0正式版本.html';

// ------------------------------------------------------------------
// 公告（★ v1.0 线上版本）
// ------------------------------------------------------------------
const DEFAULT_ANNOUNCEMENT = {
    version: '1.0',
    updateTime: '2026-12-05',
    updateNotes: [
        '🎉 动荡坦克线上版本 v1.0 更新',
        '【联机重写】彻底修复访客画面不动：广播/上报改用定时器驱动，不再受后台标签暂停影响',
        '【联机修复】解决大快照被网络拆分丢弃：服务端完整重组 WebSocket 分帧/续帧，访客画面、子弹、技能、结算实时同步',
        '【联机同步】坦克/子弹/技能/爆炸/碎片/飘字/结算全量同步，双端画面100%一致',
        '【联机流畅】新增客户端预测：访客操作立即响应，30Hz高频同步 + 平滑插值',
        '【摇杆切换】调节页新增摇杆「固定(左下)/跟随手指」模式切换',
        '【全屏】优化全屏适配：修复横竖屏切换定位错位，画面完整铺满屏幕',
        '【地图】经典地图调整为 1000×600',
        '【升级】正式上线 Render 服务器，支持跨网络实时联机对战',
        '【操作】新增操作模式切换：电脑端键鼠 / 手机端虚拟摇杆 + 开火键，双端同步联机',
        '【手机】摇杆顺手化优化（多点触控、死区、平滑跟随），左下摇杆 + 右下开火',
        '【全屏】调节页新增局内全屏与手机横屏功能，手机端自动横屏适配',
        '【精简】移除全部皮肤选项，界面更清爽',
        '【联机】房间系统：创建/加入房间、AI 补位、1v1/2v2/三人乱斗/4人乱斗'
    ]
};

function loadAnnouncement() {
    const file = path.join(ROOT, 'announcement.json');
    try {
        if (fs.existsSync(file)) {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (data && Array.isArray(data.updateNotes) && data.updateNotes.length) return data;
        }
    } catch (e) {
        console.warn('[警告] announcement.json 解析失败，使用内置公告：', e.message);
    }
    return DEFAULT_ANNOUNCEMENT;
}

// ------------------------------------------------------------------
// 静态文件
// ------------------------------------------------------------------
const MIME = {
    '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};
function sendJSON(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store'
    });
    res.end(body);
}
function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || rel === '') rel = '/' + GAME_FILE;
    const safe = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
    let filePath = path.join(ROOT, safe);
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
    fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) {
            filePath = path.join(ROOT, GAME_FILE);
            fs.stat(filePath, (e2, s2) => {
                if (e2 || !s2.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
                streamFile(req, res, filePath);
            });
            return;
        }
        streamFile(req, res, filePath);
    });
}
function streamFile(req, res, filePath) {
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(filePath).pipe(res);
}

// ------------------------------------------------------------------
// 房间系统
// ------------------------------------------------------------------
const MODE_SEATS = {
    '1v1': 2, '2v2': 4, '三人乱斗': 3, '4人乱斗': 4
};
const rooms = new Map(); // room -> { code, host, mode, aiFill, players:[], started, seed }
const sockets = new Map(); // socket -> { id, name, room, seat }

function genRoomCode() {
    let code;
    do { code = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(code));
    return code;
}
function genId() { return crypto.randomBytes(4).toString('hex'); }

function wsSend(sock, obj) {
    if (!sock || sock.destroyed) return;
    wsSendFrame(sock, 0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
}
function roomBroadcast(room, obj, exceptSock) {
    if (!room) return;
    room.players.forEach(p => { if (p.sock !== exceptSock) wsSend(p.sock, obj); });
}
function playersInfo(room) {
    return room.players.map(p => ({
        seat: p.seat, name: p.name, isHost: p.sock === room.host,
        isAI: p.isAI, ready: p.ready, connected: p.isAI ? true : !!(p.sock && !p.sock.destroyed)
    }));
}
function broadcastPlayers(room) {
    roomBroadcast(room, { t: 'players', players: playersInfo(room) });
}

function nextFreeSeat(room) {
    const max = MODE_SEATS[room.mode] || 4;
    for (let s = 1; s <= max; s++) {
        if (!room.players.some(p => p.seat === s)) return s;
    }
    return -1;
}

function fillAI(room) {
    const max = MODE_SEATS[room.mode] || 4;
    for (let s = 1; s <= max; s++) {
        if (!room.players.some(p => p.seat === s)) {
            room.players.push({ seat: s, name: 'AI', sock: null, isAI: true, ready: true });
        }
    }
    room.players.sort((a, b) => a.seat - b.seat);
}

function leaveRoom(sock) {
    const meta = sockets.get(sock);
    if (!meta || !meta.room) return;
    const room = rooms.get(meta.room);
    sockets.delete(sock);
    if (!room) return;
    const idx = room.players.findIndex(p => p.sock === sock);
    if (idx >= 0) room.players.splice(idx, 1);
    if (room.players.length === 0) { rooms.delete(meta.room); return; }
    // 房主离开 → 转移房主
    if (room.host === sock) {
        const next = room.players.find(p => !p.isAI && p.sock) || room.players[0];
        if (next && next.sock) {
            room.host = next.sock;
            roomBroadcast(room, { t: 'notice', msg: '房主已转移' });
        } else {
            rooms.delete(meta.room);
        }
    }
    wsSend(sock, { t: 'left' });
    broadcastPlayers(room);
}

// 发送一个 WebSocket 帧（opcode: 0x1 文本 / 0x8 关闭 / 0xA PONG）
function wsSendFrame(sock, opcode, payload) {
    if (!sock || sock.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, len]);
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    try { sock.write(Buffer.concat([header, payload])); } catch (e) {}
}

// ★ 修复：完整处理 WebSocket 分帧。
//   1) TCP 数据块 ≠ 完整帧，必须先拼包；
//   2) 大消息可能被拆成 FIN=0 的首帧 + 若干 continuation 帧（0x0），
//      旧实现逐块 JSON.parse，5KB+ 的快照必然解析失败被丢弃，
//      表现为「房主动、访客画面不动」。这里按 FIN/opcode 正确重组消息。
function handleWsData(sock, chunk) {
    sock._wsBuf = sock._wsBuf && sock._wsBuf.length ? Buffer.concat([sock._wsBuf, chunk]) : chunk;
    if (sock._wsBuf.length > 8 * 1024 * 1024) { try { sock.destroy(); } catch (e) {} return; }
    if (!sock._wsFrag) sock._wsFrag = [];

    while (!sock.destroyed) {
        const buf = sock._wsBuf;
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f, offset = 2;
        if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2); offset = 4;
        } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2)); offset = 10;
        }
        const masked = (buf[1] & 0x80) !== 0;
        const total = offset + (masked ? 4 : 0) + len;
        if (buf.length < total) return;

        const mask = masked ? buf.slice(offset, offset + 4) : null;
        const payload = Buffer.from(buf.slice(offset + (masked ? 4 : 0), total));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        sock._wsBuf = buf.slice(total);

        // 控制帧
        if (opcode === 0x8) { leaveRoom(sock); try { sock.end(); } catch (e) {} return; }
        if (opcode === 0x9) { wsSendFrame(sock, 0xA, payload); continue; }
        if (opcode === 0xA) continue;

        // 数据帧：0x1 起始 / 0x0 续帧
        if (opcode === 0x1) sock._wsFrag = [payload];
        else if (opcode === 0x0) sock._wsFrag.push(payload);
        else continue;

        if (!fin) continue;              // 等后续 continuation 帧
        const full = sock._wsFrag.length === 1 ? sock._wsFrag[0] : Buffer.concat(sock._wsFrag);
        sock._wsFrag = [];
        let msg;
        try { msg = JSON.parse(full.toString('utf8')); } catch (e) { continue; }
        handleMessage(sock, msg);
        if (sock.destroyed) return;
    }
}

function handleMessage(sock, msg) {
    const meta = sockets.get(sock) || { id: genId(), name: '玩家', room: null, seat: 0 };
    sockets.set(sock, meta);
    const room = meta.room ? rooms.get(meta.room) : null;

    switch (msg.t) {
        case 'create': {
            if (meta.room) leaveRoom(sock);
            const code = genRoomCode();
            const mode = MODE_SEATS[msg.mode] ? msg.mode : '1v1';
            const nr = { code, host: sock, mode, aiFill: !!msg.aiFill, players: [], started: false, seed: Math.floor(Math.random() * 1e9) };
            rooms.set(code, nr);
            const name = String(msg.name || '房主').slice(0, 12);
            nr.players.push({ seat: 1, name, sock, isAI: false, ready: true });
            meta.room = code; meta.seat = 1; meta.name = name;
            wsSend(sock, { t: 'created', room: code, seat: 1, mode, aiFill: nr.aiFill, players: playersInfo(nr), host: true });
            broadcastPlayers(nr);
            console.log('[房间] 创建', code, mode, 'AI补位=' + nr.aiFill);
            break;
        }
        case 'join': {
            if (meta.room) leaveRoom(sock);
            const code = String(msg.room || '').trim();
            const r = rooms.get(code);
            if (!r) { wsSend(sock, { t: 'error', msg: '房间不存在，请检查 4 位房间号' }); return; }
            if (r.started) { wsSend(sock, { t: 'error', msg: '对局已开始，请稍后再试' }); return; }
            let seat = parseInt(msg.seat, 10);
            if (!(seat >= 1 && seat <= (MODE_SEATS[r.mode] || 4)) || r.players.some(p => p.seat === seat && !p.isAI)) {
                seat = nextFreeSeat(r);
            }
            if (seat < 0) { wsSend(sock, { t: 'error', msg: '房间已满' }); return; }
            const aiIdx = r.players.findIndex(p => p.seat === seat && p.isAI);
            if (aiIdx >= 0) r.players.splice(aiIdx, 1);
            const name = String(msg.name || ('玩家' + seat)).slice(0, 12);
            r.players.push({ seat, name, sock, isAI: false, ready: false });
            r.players.sort((a, b) => a.seat - b.seat);
            meta.room = code; meta.seat = seat; meta.name = name;
            wsSend(sock, { t: 'joined', room: code, seat, mode: r.mode, aiFill: r.aiFill, players: playersInfo(r), host: false, seed: r.seed });
            broadcastPlayers(r);
            roomBroadcast(r, { t: 'notice', msg: name + ' 加入了房间' }, sock);
            console.log('[房间] ' + name + ' 加入 ' + code + ' 座位' + seat);
            break;
        }
        case 'ready': {
            if (!room) return;
            const p = room.players.find(x => x.sock === sock);
            if (p) p.ready = !!msg.ready;
            broadcastPlayers(room);
            break;
        }
        case 'kick': {
            if (!room || room.host !== sock) return;
            const target = room.players.find(x => x.seat === msg.seat && !x.isAI);
            if (target && target.sock) {
                wsSend(target.sock, { t: 'kicked' });
                leaveRoom(target.sock);
            }
            break;
        }
        case 'start': {
            if (!room || room.host !== sock) return;
            if (room.aiFill) fillAI(room);
            room.started = true;
            room.seed = Math.floor(Math.random() * 1e9);
            const seats = playersInfo(room);
            roomBroadcast(room, { t: 'start', mode: room.mode, aiFill: room.aiFill, seed: room.seed, seats });
            console.log('[房间] ' + room.code + ' 开始对局', room.mode, JSON.stringify(seats.map(s => s.seat)));
            break;
        }
        case 'input': {
            if (!room || !room.started) return;
            const seat = meta.seat;
            roomBroadcast(room, {
                t: 'input', seat,
                up: !!msg.up, down: !!msg.down, left: !!msg.left, right: !!msg.right,
                fire: !!msg.fire, angle: typeof msg.angle === 'number' ? msg.angle : null
            }, sock); // 发给其他人（含房主）
            break;
        }
        case 'snapshot': {
            if (!room) return;
            roomBroadcast(room, { t: 'snapshot', state: msg.state }, sock);
            break;
        }
        case 'event': {
            if (!room) return;
            roomBroadcast(room, { t: 'event', ev: msg.ev }, sock);
            break;
        }
        case 'gameover': {
            // ★ 修复：房主结算后必须把胜负广播给所有访客，否则访客不弹结算窗
            if (!room) return;
            roomBroadcast(room, {
                t: 'gameover',
                winners: Array.isArray(msg.winners) ? msg.winners : [],
                team: msg.team || 0,
                scores: Array.isArray(msg.scores) ? msg.scores : [0,0,0,0],
                text: typeof msg.text === 'string' ? msg.text : ''
            }, sock);
            break;
        }
        case 'next': {
            if (!room) return;
            room.started = false;
            roomBroadcast(room, { t: 'next', seed: Math.floor(Math.random() * 1e9) });
            break;
        }
        case 'leave': {
            leaveRoom(sock);
            break;
        }
    }
}

function handleUpgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
        'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    wsSend(socket, { t: 'welcome', msg: '动荡坦克线上版本 v1.0 联机服务器', online: totalOnline() });
    socket._wsBuf = Buffer.alloc(0);
    socket._wsFrag = [];
    socket.on('data', chunk => handleWsData(socket, chunk));
    socket.on('close', () => leaveRoom(socket));
    socket.on('error', () => leaveRoom(socket));
}
function totalOnline() { return sockets.size; }

// ------------------------------------------------------------------
// HTTP
// ------------------------------------------------------------------
const server = http.createServer((req, res) => {
    let pathname;
    try { pathname = new URL(req.url, 'http://' + (req.headers.host || 'localhost')).pathname; }
    catch (e) { res.writeHead(400); res.end('Bad Request'); return; }
    if (pathname === '/api/announcement') { sendJSON(res, 200, loadAnnouncement()); return; }
    if (pathname === '/api/status') {
        sendJSON(res, 200, {
            ok: true, online: true, onlinePlayers: totalOnline(),
            rooms: rooms.size, protocol: 'v1.0', build: '2026-12-05-frame-buffer-v3',
            roomList: [...rooms.values()].map(r => ({ room: r.code, mode: r.mode, players: r.players.length, started: r.started }))
        });
        return;
    }
    if (pathname === '/api/health') { sendJSON(res, 200, { ok: true, uptime: Math.floor(process.uptime()) }); return; }
    serveStatic(req, res, pathname);
});
server.on('upgrade', handleUpgrade);
server.listen(PORT, HOST, () => {
    console.log('====================================================');
    console.log('  动荡坦克线上版本 v1.0 正式版本 · 联机服务器已启动');
    console.log('  游戏：   http://localhost:' + PORT + '/' + GAME_FILE);
    console.log('  公告：   http://localhost:' + PORT + '/api/announcement');
    console.log('  状态：   http://localhost:' + PORT + '/api/status');
    console.log('  房间：   http://localhost:' + PORT + '/api/status 查看 roomList');
    console.log('  联机：   WebSocket ws://localhost:' + PORT);
    console.log('====================================================');
});
