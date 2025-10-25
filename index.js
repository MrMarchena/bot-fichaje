/*
Bot de fichaje para WhatsApp - archivo principal (index.js)
Tecnologías: whatsapp-web.js (LocalAuth), googleapis (Sheets), node-cron

INSTRUCCIONES RÁPIDAS:
1) Coloca este proyecto en tu hosting con Node.js.
2) Crea un Service Account en Google Cloud y descarga el JSON -> guárdalo como "credentials.json" en la raíz.
3) Comparte la hoja de cálculo con el email del service account (en el JSON).
4) Configura SPREADSHEET_ID en la variable SPREADSHEET_ID más abajo.
5) Instala dependencias: npm install whatsapp-web.js qrcode-terminal googleapis node-cron express csv-writer
6) Ejecuta: node index.js
7) Escanea el QR con el número WhatsApp que usarás como bot.

_____________________________________________________________________
Estructura de la spreadsheet (usa la primera hoja llamada "Fichajes")
Columnas por fila:
[Fecha, Nombre, Teléfono, TipoEvento, HoraISO, InfoExtra, Lat, Lng]
TipoEvento = entrada | pausa_inicio | pausa_fin | salida | auto_9h
InfoExtra puede contener duración de pausa o texto relevante.
_____________________________________________________________________
Este script:
- Registra usuarios la primera vez que escriben (pidiendo nombre si no lo tiene)
- Acepta comandos: entrada, pausa, reanudar, salida, resumen
- Guarda eventos en Google Sheets
- Mantiene un estado en memoria para cada usuario (entrada actual, pausas)
- Ejecuta un cron diario para asignar 9h automáticas si no ficharon
- Ofrece un endpoint web simple para descargar CSV (opcional)
____________________________________________________________________
NOTAS DE SEGURIDAD
- LocalAuth guarda la sesión de WhatsApp en .wwebjs_auth (no compartas)
- credentials.json contiene credenciales sensibles -> protégelas
____________________________________________________________________
*/

const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { google } = require('googleapis');
const cron = require('node-cron');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { createObjectCsvWriter } = require('csv-writer');

// ====== CONFIG ======
const SPREADSHEET_ID = 'TU_SPREADSHEET_ID_AQUI'; // <- reemplaza
const SHEET_NAME = 'Fichajes';
const PORT = process.env.PORT || 3000;
const AUTO_FILL_HOUR = 18; // hora del día (24h) para ejecutar el auto-fill (ej: 18 == 18:00)
const DEFAULT_WORK_HOURS = 9; // horas a asignar si no ficharon

// ====== SETUP GOOGLE SHEETS ======
const auth = new google.auth.GoogleAuth({
  keyFile: path.join(__dirname, 'credentials.json'),
  scopes: ['https://www.googleapis.com/auth/spreadsheets']
});

async function appendRow(values) {
  const client = await auth.getClient();
  const sheets = google.sheets({ version: 'v4', auth: client });
  await sheets.spreadsheets.values.append({
    spreadsheetId: SPREADSHEET_ID,
    range: `${SHEET_NAME}!A1`,
    valueInputOption: 'RAW',
    requestBody: { values: [values] }
  });
}

// También guardamos un log local para redundancia
function appendLocalLog(obj) {
  const logfile = path.join(__dirname, 'fichajes_log.json');
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(logfile)); } catch (e) { arr = []; }
  arr.push(obj);
  fs.writeFileSync(logfile, JSON.stringify(arr, null, 2));
}

// ====== ESTADO EN MEMORIA ======
// Estructura: { '<phoneNumber>': { registeredName, lastEntryISO, pauses: [{start, end}], inPause, phone } }
const state = {};

// Intenta cargar estado previo si existe
const stateFile = path.join(__dirname, 'state.json');
try {
  const s = JSON.parse(fs.readFileSync(stateFile));
  Object.assign(state, s);
  console.log('Estado cargado desde state.json');
} catch (e) {
  console.log('No se encontró state.json — arrancando con estado vacío');
}

function saveState() {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

// ====== UTILIDADES DE FECHA/HORA ======
function nowISO() { return new Date().toISOString(); }
function formatTimeFromISO(iso) { return new Date(iso).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }); }

function durationMs(startIso, endIso) {
  return new Date(endIso) - new Date(startIso);
}

function msToHoursMinutes(ms) {
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${m}min`;
}

// ====== WHATSAPP CLIENT ======
const client = new Client({
  authStrategy: new LocalAuth({ clientId: 'bot-fichaje' }),
  puppeteer: { headless: true }
});

client.on('qr', qr => { qrcode.generate(qr, { small: true }); console.log('Escanea el QR con el número del bot'); });
client.on('ready', () => { console.log('✅ WhatsApp client listo'); });

// Manejo de mensajes
client.on('message', async msg => {
  try {
    const from = msg.from; // formato 346xxxxxxxxx@c.us
    const phone = from.split('@')[0];

    // Si el usuario no está registrado en estado, le pedimos nombre
    if (!state[phone] || !state[phone].registeredName) {
      // Si el mensaje contiene 'nombre:' lo guardamos
      const body = msg.body ? msg.body.trim() : '';
      if (body.toLowerCase().startsWith('nombre:')) {
        const nombre = body.split(':').slice(1).join(':').trim();
        state[phone] = state[phone] || { phone };
        state[phone].registeredName = nombre;
        saveState();
        await msg.reply(`Gracias ${nombre}. Ahora puedes usar los comandos: entrada, pausa, reanudar, salida, resumen.`);
        // log en sheets
        await appendRow([new Date().toLocaleDateString('es-ES'), nombre, phone, 'registro', nowISO(), 'registro inicial', '', '']);
        return;
      } else {
        await msg.reply('Hola 👋 para registrarte por favor responde con: \n\nnombre: Tu Nombre Completo');
        return;
      }
    }

    // Usuario ya conocido
    const user = state[phone];
    const name = user.registeredName;
    const text = (msg.body || '').trim().toLowerCase();

    // Soportar ubicación si el usuario la envía
    if (msg.type === 'location') {
      const loc = msg.location; // { latitude, longitude, name, address }
      await msg.reply(`📍 Ubicación recibida: ${loc.latitude}, ${loc.longitude}`);
      await appendRow([new Date().toLocaleDateString('es-ES'), name, phone, 'ubicacion', nowISO(), `${loc.name || ''} ${loc.address || ''}`, loc.latitude, loc.longitude]);
      appendLocalLog({ date: nowISO(), phone, name, event: 'ubicacion', lat: loc.latitude, lng: loc.longitude });
      return;
    }

    // Comandos principales
    if (['entrada', '1'].includes(text)) {
      // Si ya tenía una entrada abierta sin cierre, informamos
      if (user.lastEntryISO && !user.lastExitISO && !user.inPause) {
        await msg.reply(`⚠️ Parece que ya tienes una entrada registrada a las ${formatTimeFromISO(user.lastEntryISO)}. Si quieres finalizar, envía 'salida'.`);
        return;
      }

      const iso = nowISO();
      user.lastEntryISO = iso;
      user.pausas = user.pausas || [];
      user.inPause = false;
      saveState();

      await msg.reply(`✅ Has activado/fichado la entrada a las ${formatTimeFromISO(iso)}.`);
      await appendRow([new Date().toLocaleDateString('es-ES'), name, phone, 'entrada', iso, '', '', '']);
      appendLocalLog({ date: iso, phone, name, event: 'entrada' });
      return;
    }

    if (['pausa', '2'].includes(text)) {
      if (!user.lastEntryISO) { await msg.reply('❗ No tienes una entrada registrada. Envía "entrada" antes de pausar.'); return; }
      if (user.inPause) { await msg.reply('❗ Ya estás en pausa. Envía "reanudar" cuando vuelvas.'); return; }
      const iso = nowISO();
      user.pausas = user.pausas || [];
      user.pausas.push({ start: iso, end: null });
      user.inPause = true;
      saveState();
      await msg.reply(`🍽️ Pausa iniciada a las ${formatTimeFromISO(iso)}.`);
      await appendRow([new Date().toLocaleDateString('es-ES'), name, phone, 'pausa_inicio', iso, '', '', '']);
      appendLocalLog({ date: iso, phone, name, event: 'pausa_inicio' });
      return;
    }

    if (['reanudar', '3'].includes(text)) {
      if (!user.inPause) { await msg.reply('❗ No estás en pausa actualmente.'); return; }
      const iso = nowISO();
      const lastPause = user.pausas[user.pausas.length - 1];
      lastPause.end = iso;
      user.inPause = false;
      saveState();

      // calcular duración de la pausa
      const durMs = durationMs(lastPause.start, lastPause.end);
      const durText = msToHoursMinutes(durMs);

      await msg.reply(`✅ Pausa finalizada a las ${formatTimeFromISO(iso)}. Duración: ${durText}.`);
      await appendRow([new Date().toLocaleDateString('es-ES'), name, phone, 'pausa_fin', iso, durText, '', '']);
      appendLocalLog({ date: iso, phone, name, event: 'pausa_fin', duration: durText });
      return;
    }

    if (['salida', '4'].includes(text)) {
      if (!user.lastEntryISO) { await msg.reply('❗ No hay entrada registrada para finalizar.'); return; }
      if (user.inPause) { await msg.reply('❗ Estás en pausa. Envía "reanudar" antes de finalizar la jornada.'); return; }

      const isoSalida = nowISO();
      const entrada = user.lastEntryISO;
      // sumar pausas
      let pausasMs = 0;
      if (user.pausas && user.pausas.length) {
        user.pausas.forEach(p => { if (p.start && p.end) pausasMs += durationMs(p.start, p.end); });
      }
      const totalMs = durationMs(entrada, isoSalida) - pausasMs;
      const totalText = msToHoursMinutes(totalMs);

      // guardamos evento salida
      await appendRow([new Date().toLocaleDateString('es-ES'), name, phone, 'salida', isoSalida, totalText, '', '']);
      appendLocalLog({ date: isoSalida, phone, name, event: 'salida', total: totalText });

      // respondemos al empleado
      await msg.reply(`🚪 Has finalizado tu jornada a las ${formatTimeFromISO(isoSalida)}. Total trabajado hoy: ${totalText}.`);

      // limpiamos estado de entrada (mantener historial de pausas si quisieras)
      user.lastExitISO = isoSalida;
      user.lastEntryISO = null;
      user.pausas = [];
      user.inPause = false;
      saveState();
      return;
    }

    if (['resumen', '5'].includes(text)) {
      // Resumen simple: desde entrada(s) locales en el día
      // Buscaremos en local log las entradas de los últimos 7 días y haremos suma
      const logfile = path.join(__dirname, 'fichajes_log.json');
      let arr = [];
      try { arr = JSON.parse(fs.readFileSync(logfile)); } catch (e) { arr = []; }
      const phoneEvents = arr.filter(r => r.phone === phone);
      // sumar salidas y auto_9h de los últimos 30 días
      const recent = phoneEvents.slice(-100);
      // cálculo sencillo de totales por día — búsqueda básica
      const totalsByDay = {};
      for (const ev of recent) {
        const d = (new Date(ev.date)).toLocaleDateString('es-ES');
        if (!totalsByDay[d]) totalsByDay[d] = 0;
        if (ev.event === 'salida' && ev.total) {
          // ev.total formato e.g. '8h 30min' -> parsear
          const parts = ev.total.match(/(\d+)h\s*(\d+)min/);
          if (parts) { totalsByDay[d] += parseInt(parts[1]) * 60 + parseInt(parts[2]); }
        }
        if (ev.event === 'auto_9h') { totalsByDay[d] += DEFAULT_WORK_HOURS * 60; }
      }

      // construir mensaje resumen (últimos 7 días)
      const last7 = Object.entries(totalsByDay).slice(-7);
      let msgText = `📊 Resumen (últimos días):\n`;
      let grandTotalMin = 0;
      for (const [day, min] of last7) {
        grandTotalMin += min;
        const h = Math.floor(min/60); const m = min%60;
        msgText += `${day}: ${h}h ${m}min\n`;
      }
      const gh = Math.floor(grandTotalMin/60); const gm = grandTotalMin%60;
      msgText += `\nTotal periodo: ${gh}h ${gm}min`;
      await msg.reply(msgText);
      return;
    }

    // Si llega aquí, no se reconoce el comando
    await msg.reply('Comando no reconocido. Usa: entrada, pausa, reanudar, salida, resumen.');

  } catch (err) {
    console.error('Error en message handler', err);
    try { await msg.reply('❗ Ha ocurrido un error procesando tu solicitud. Intenta de nuevo.'); } catch (e) {}
  }
});

// Iniciar cliente
client.initialize();

// ====== CRON: auto-fill 9h para los que no ficharon ======
// Ejecutamos a la hora configurada cada día
cron.schedule(`0 ${AUTO_FILL_HOUR} * * *`, async () => {
  console.log('Ejecutando tarea diaria de auto-fill');
  // revisamos state y para cada usuario sin entrada del día actual, añadimos auto_9h
  const today = new Date().toLocaleDateString('es-ES');
  for (const phone of Object.keys(state)) {
    const u = state[phone];
    // buscar en local log si hay ya alguna entrada del día
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(path.join(__dirname, 'fichajes_log.json'))); } catch (e) { arr = []; }
    const hasToday = arr.some(r => r.phone === phone && (new Date(r.date)).toLocaleDateString('es-ES') === today && (r.event === 'entrada' || r.event === 'salida' || r.event === 'auto_9h'));
    if (!hasToday) {
      // crear registro auto
      const nowIso = nowISO();
      const totalText = `${DEFAULT_WORK_HOURS}h 0min`;
      await appendRow([today, u.registeredName || '', phone, 'auto_9h', nowIso, totalText, '', '']);
      appendLocalLog({ date: nowIso, phone, name: u.registeredName || '', event: 'auto_9h', total: totalText });

      // avisar al empleado por WhatsApp si está en la lista y el cliente está listo
      try {
        const chatId = `${phone}@c.us`;
        await client.sendMessage(chatId, `⏰ Aviso: No detectamos fichaje hoy. Se ha registrado automáticamente ${DEFAULT_WORK_HOURS}h para la fecha ${today}.");
      } catch (e) { console.log('No se pudo enviar aviso al usuario', phone, e); }
    }
  }
});

// ====== ENDPOINTS WEB (opcional) ======
// Un endpoint para descargar CSV con el log local (útil si tu hosting sirve web)
const app = express();
app.get('/download-log', async (req, res) => {
  const logfile = path.join(__dirname, 'fichajes_log.json');
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(logfile)); } catch (e) { arr = []; }
  // generar CSV temporal
  const csvPath = path.join(__dirname, 'fichajes_export.csv');
  const csvWriter = createObjectCsvWriter({ path: csvPath, header: [
    {id: 'date', title: 'date'}, {id: 'phone', title: 'phone'}, {id: 'name', title: 'name'}, {id: 'event', title: 'event'}, {id: 'total', title: 'total'}, {id: 'duration', title: 'duration'}
  ]});
  await csvWriter.writeRecords(arr);
  res.download(csvPath, 'fichajes_export.csv');
});

app.listen(PORT, () => { console.log(`Servidor web escuchando en http://localhost:${PORT}`); });

// Guardado periódico del estado (por si el proceso muere)
setInterval(() => { saveState(); }, 60_000);

// Fin del archivo
