const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

app.use(express.static("public"));
app.get("/health", (_, res) => res.json({ ok: true }));

const rooms = new Map();
const makeCode = () => crypto.randomBytes(3).toString("hex").toUpperCase();
const cleanName = s => String(s || "").trim().replace(/[<>]/g, "").slice(0, 18);

function publicState(room) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    hostId: room.hostId,
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, alive: p.alive,
      isHost: p.id === room.hostId
    })),
    message: room.message,
    winner: room.winner,
    nightStep: room.nightStep
  };
}
function broadcast(room) {
  io.to(room.code).emit("state", publicState(room));
}
function privateRole(room, player) {
  player.socket.emit("private-role", {
    role: player.role,
    description: roleDescription(player.role),
    teammates: player.role === "مافيا"
      ? [...room.players.values()].filter(p => p.role === "مافيا" && p.id !== player.id).map(p => p.name)
      : []
  });
}
function roleDescription(role) {
  return {
    "مافيا": "أنت من المافيا. اختروا ضحية في الليل، وحاولوا ألا تُكشفوا.",
    "طبيب": "اختر لاعبًا لتحميه من هجوم المافيا كل ليلة. يمكنك حماية نفسك.",
    "محقق": "افحص لاعبًا كل ليلة لمعرفة إن كان من المافيا.",
    "مواطن": "ليس لديك قدرة ليلية. ناقشوا الأدلة وصوّتوا لطرد المافيا."
  }[role] || "";
}
function alive(room) { return [...room.players.values()].filter(p => p.alive); }
function findPlayer(room, id) { return room.players.get(id); }
function emitPrivate(player, event, data) { player.socket.emit(event, data); }

function endIfNeeded(room) {
  const mafia = alive(room).filter(p => p.role === "مافيا").length;
  const others = alive(room).length - mafia;
  if (mafia === 0) room.winner = "فاز المواطنون!";
  else if (mafia >= others) room.winner = "فازت المافيا!";
  if (room.winner) {
    room.phase = "ended";
    room.message = room.winner;
    for (const p of room.players.values()) emitPrivate(p, "game-over", {
      winner: room.winner,
      roles: [...room.players.values()].map(x => ({ name: x.name, role: x.role, alive: x.alive }))
    });
    broadcast(room);
    return true;
  }
  return false;
}
function startNight(room) {
  room.phase = "night";
  room.round += 1;
  room.nightStep = "mafia";
  room.mafiaChoice = null;
  room.doctorChoice = null;
  room.detectiveChoice = null;
  room.message = `حلّ الليل — الجولة ${room.round}. المافيا تختار هدفها.`;
  broadcast(room);
  const mafia = alive(room).filter(p => p.role === "مافيا");
  mafia.forEach(p => emitPrivate(p, "your-action", {
    step: "mafia", title: "اختيار الضحية", description: "اتفقوا سرًا واختاروا لاعبًا لاستهدافه."
  }));
}
function beginDoctor(room) {
  room.nightStep = "doctor";
  room.message = "الطبيب يستيقظ الآن.";
  broadcast(room);
  const doc = alive(room).find(p => p.role === "طبيب");
  if (!doc) return beginDetective(room);
  emitPrivate(doc, "your-action", {
    step: "doctor", title: "حماية لاعب", description: "اختر لاعبًا لحمايته هذه الليلة."
  });
}
function beginDetective(room) {
  room.nightStep = "detective";
  room.message = "المحقق يستيقظ الآن.";
  broadcast(room);
  const detective = alive(room).find(p => p.role === "محقق");
  if (!detective) return resolveNight(room);
  emitPrivate(detective, "your-action", {
    step: "detective", title: "فحص لاعب", description: "اختر لاعبًا لفحصه."
  });
}
function resolveNight(room) {
  if (room.mafiaChoice && room.mafiaChoice !== room.doctorChoice) {
    const victim = findPlayer(room, room.mafiaChoice);
    if (victim && victim.alive) victim.alive = false;
    room.message = victim
      ? `أشرقت الشمس. تم العثور على ${victim.name} مقتولًا. كان دوره: ${victim.role}.`
      : "أشرقت الشمس، ولم تقع ضحية.";
  } else {
    room.message = "أشرقت الشمس. لم تقع ضحية هذه الليلة!";
  }
  room.phase = "day";
  room.nightStep = null;
  broadcast(room);
  if (!endIfNeeded(room)) {
    room.phase = "day";
    broadcast(room);
  }
}
function beginVote(room) {
  room.phase = "vote";
  room.votes = new Map();
  room.message = "وقت التصويت. كل لاعب حي يصوّت سرًا لشخص واحد.";
  broadcast(room);
  for (const p of alive(room)) emitPrivate(p, "your-action", {
    step: "vote", title: "تصويت الإقصاء", description: "اختر اللاعب الذي تريد إخراجه من المدينة."
  });
}
function resolveVote(room) {
  const counts = new Map();
  for (const target of room.votes.values()) counts.set(target, (counts.get(target) || 0) + 1);
  const max = Math.max(0, ...counts.values());
  const winners = [...counts.entries()].filter(([, count]) => count === max && max > 0).map(([id]) => id);
  if (winners.length === 1) {
    const out = findPlayer(room, winners[0]);
    if (out && out.alive) {
      out.alive = false;
      room.message = `تم إقصاء ${out.name}. كان دوره: ${out.role}.`;
    }
  } else {
    room.message = "انتهى التصويت بالتعادل. لم يتم إقصاء أي لاعب.";
  }
  room.phase = "day-result";
  broadcast(room);
  if (!endIfNeeded(room)) broadcast(room);
}

io.on("connection", socket => {
  socket.on("create-room", ({ name }, cb) => {
    name = cleanName(name);
    if (!name) return cb?.({ error: "اكتب اسمك أولًا." });
    let code;
    do { code = makeCode(); } while (rooms.has(code));
    const room = {
      code, hostId: socket.id, players: new Map(), phase: "lobby",
      round: 0, message: "بانتظار اللاعبين…", winner: null,
      nightStep: null, votes: new Map()
    };
    room.players.set(socket.id, { id: socket.id, socket, name, alive: true, role: null });
    rooms.set(code, room);
    socket.join(code);
    cb?.({ code });
    broadcast(room);
  });

  socket.on("join-room", ({ code, name }, cb) => {
    code = String(code || "").trim().toUpperCase();
    name = cleanName(name);
    const room = rooms.get(code);
    if (!room) return cb?.({ error: "الغرفة غير موجودة." });
    if (room.phase !== "lobby") return cb?.({ error: "اللعبة بدأت بالفعل." });
    if (!name) return cb?.({ error: "اكتب اسمك." });
    if (room.players.size >= 10) return cb?.({ error: "الغرفة مكتملة (10 لاعبين)." });
    if ([...room.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase()))
      return cb?.({ error: "هذا الاسم مستخدم في الغرفة." });
    room.players.set(socket.id, { id: socket.id, socket, name, alive: true, role: null });
    socket.join(code);
    cb?.({ ok: true });
    broadcast(room);
  });

  socket.on("start-game", (_, cb) => {
    const room = [...rooms.values()].find(r => r.players.has(socket.id));
    if (!room) return cb?.({ error: "لم يتم العثور على الغرفة." });
    if (room.hostId !== socket.id) return cb?.({ error: "المضيف فقط يبدأ اللعبة." });
    if (room.phase !== "lobby") return cb?.({ error: "اللعبة بدأت." });
    const list = [...room.players.values()];
    if (list.length < 5) return cb?.({ error: "تحتاج اللعبة إلى 5 لاعبين على الأقل." });
    const roles = [];
    const mafiaCount = list.length >= 8 ? 2 : 1;
    for (let i = 0; i < mafiaCount; i++) roles.push("مافيا");
    roles.push("طبيب", "محقق");
    while (roles.length < list.length) roles.push("مواطن");
    for (let i = roles.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [roles[i], roles[j]] = [roles[j], roles[i]];
    }
    list.forEach((p, i) => { p.role = roles[i]; p.alive = true; privateRole(room, p); });
    room.phase = "roles";
    room.message = "تم توزيع الأدوار سرًا. افتح بطاقتك الخاصة.";
    broadcast(room);
    cb?.({ ok: true });
  });

  socket.on("ready-night", (_, cb) => {
    const room = [...rooms.values()].find(r => r.players.has(socket.id));
    if (!room || room.hostId !== socket.id) return cb?.({ error: "المضيف فقط يتحكم بمراحل اللعبة." });
    if (room.phase !== "roles" && room.phase !== "day-result") return cb?.({ error: "لا يمكن بدء الليل الآن." });
    startNight(room); cb?.({ ok: true });
  });

  socket.on("action", ({ targetId }, cb) => {
    const room = [...rooms.values()].find(r => r.players.has(socket.id));
    const actor = room && findPlayer(room, socket.id);
    const target = room && findPlayer(room, targetId);
    if (!room || !actor || !actor.alive || !target || !target.alive)
      return cb?.({ error: "اختيار غير صالح." });

    if (room.phase === "night") {
      if (room.nightStep === "mafia" && actor.role === "مافيا") {
        if (target.role === "مافيا") return cb?.({ error: "لا يمكنك استهداف فرد من المافيا." });
        room.mafiaChoice = target.id;
        // First mafia vote locks the choice; additional mafia can overwrite until host advances.
        cb?.({ ok: true, message: "تم تسجيل اختيار المافيا." });
        const mafiaAlive = alive(room).filter(p => p.role === "مافيا");
        if (mafiaAlive.every(p => room.mafiaChoice)) beginDoctor(room);
        return;
      }
      if (room.nightStep === "doctor" && actor.role === "طبيب") {
        room.doctorChoice = target.id;
        cb?.({ ok: true });
        beginDetective(room); return;
      }
      if (room.nightStep === "detective" && actor.role === "محقق") {
        room.detectiveChoice = target.id;
        emitPrivate(actor, "investigation-result", {
          name: target.name, isMafia: target.role === "مافيا"
        });
        cb?.({ ok: true });
        resolveNight(room); return;
      }
    }
    if (room.phase === "vote") {
      room.votes.set(actor.id, target.id);
      cb?.({ ok: true });
      if (alive(room).every(p => room.votes.has(p.id))) resolveVote(room);
      return;
    }
    cb?.({ error: "ليس دورك الآن." });
  });

  socket.on("host-advance", (_, cb) => {
    const room = [...rooms.values()].find(r => r.players.has(socket.id));
    if (!room || room.hostId !== socket.id) return cb?.({ error: "المضيف فقط." });
    if (room.phase === "day") beginVote(room);
    else if (room.phase === "vote") resolveVote(room);
    else return cb?.({ error: "لا يوجد انتقال متاح الآن." });
    cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    for (const [code, room] of rooms) {
      if (!room.players.has(socket.id)) continue;
      const p = room.players.get(socket.id);
      if (room.phase === "lobby") {
        room.players.delete(socket.id);
        if (room.players.size === 0) rooms.delete(code);
        else {
          if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
          broadcast(room);
        }
      } else {
        p.alive = false;
        room.message = `${p.name} غادر الاتصال وتم اعتباره خارج اللعبة.`;
        if (room.hostId === socket.id) room.hostId = alive(room)[0]?.id || room.players.keys().next().value;
        broadcast(room);
        endIfNeeded(room);
      }
      break;
    }
  });
});

server.listen(PORT, () => console.log(`Mafia server running on port ${PORT}`));
