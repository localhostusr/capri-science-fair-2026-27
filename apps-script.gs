/**
 * Capri Science Fair 2026-27 — Google Apps Script Backend
 *
 * SETUP INSTRUCTIONS:
 * Reuses the 2026 spreadsheet (renamed, old rows deleted) and the 2026 Apps Script project.
 * TO UPDATE: open the existing project, paste this file into Code.gs, then
 * Deploy > Manage deployments > pencil > Version: New version > Deploy.
 * Never "New deployment" (that changes the Web App URL).
 *
 * ORIGINAL FIRST-TIME SETUP:
 * 1. Go to https://script.google.com and create a new project
 * 2. Paste this entire file into Code.gs
 * 3. Run the setup() function once (it will create the spreadsheet)
 * 4. Deploy > New Deployment > Web App
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Copy the Web App URL and paste it into script.js CONFIG.APPS_SCRIPT_URL
 * 6. Set CONFIG.BACKEND_LIVE = true in script.js
 */

// ===== Configuration =====
// LOCKED to a specific spreadsheet ID so the script can never accidentally
// create or attach to a different sheet. DO NOT change this without also
// updating the actual sheet it points to.
const SPREADSHEET_ID = '1MdSP6gHM4ARZlQekV2MleN_z81r0hbm0IkBb4UYpA-E';
const SPREADSHEET_NAME = 'Capri Science Fair 2026-27 — Sign-Ups';
// Admins who have access to the spreadsheet (used for sharing on setup)
const ADMIN_EMAILS = ['capriptapresident@gmail.com', 'christopher.kohl@gmail.com', 'tracykohl06@gmail.com'];
// Notification recipients — Chris and Kris (Science Fair coordinator) get sign-up notification emails
const NOTIFY_EMAILS = ['christopher.kohl@gmail.com', 'krisdthomson@gmail.com'];
// Final Approval and sign-up close are both Thu Nov 12 (Kris, 2026-10-05)
const DEADLINE = new Date('2026-11-12T23:55:00');

// ===== Setup (DISABLED — spreadsheet already exists and is locked by ID) =====
// This function is intentionally a no-op that throws. The original setup logic
// has been removed to prevent accidental sheet creation. If you need to recreate
// the sheet, do it manually and update SPREADSHEET_ID above.
function setup() {
    throw new Error('setup() is disabled. Spreadsheet is locked to ID: ' + SPREADSHEET_ID);
}

// ===== Web App Entry Point =====
function doPost(e) {
    try {
        const data = cleanSignup(JSON.parse(e.postData.contents));

        // Basic server-side checks (the form checks these too)
        if (!data.studentName || !data.parentName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.parentEmail)) {
            return ContentService.createTextOutput(JSON.stringify({
                status: 'error',
                message: 'Missing or invalid required fields'
            })).setMimeType(ContentService.MimeType.JSON);
        }

        // Check deadline
        if (new Date() > DEADLINE) {
            return ContentService.createTextOutput(JSON.stringify({
                status: 'error',
                message: 'Sign-ups are closed'
            })).setMimeType(ContentService.MimeType.JSON);
        }

        // Check for duplicates (by email + student name)
        const sheet = getSheet();
        const existing = sheet.getDataRange().getValues();
        const isDuplicate = existing.some(row =>
            row[1]?.toString().toLowerCase() === data.studentName?.toLowerCase() &&
            row[10]?.toString().toLowerCase() === data.parentEmail?.toLowerCase()
        );

        if (isDuplicate) {
            return ContentService.createTextOutput(JSON.stringify({
                status: 'duplicate',
                message: 'This student has already been signed up'
            })).setMimeType(ContentService.MimeType.JSON);
        }

        // Write to spreadsheet
        sheet.appendRow([
            new Date().toLocaleString(),
            data.studentName,
            data.grade,
            data.teacher,
            data.isGroup,
            data.groupMembers || '',
            data.projectTitle,
            data.projectDescription,
            data.category || '',
            data.parentName,
            data.parentEmail,
            data.parentPhone || '',
            data.needBoard,
            data.needPower,
            data.specialNeeds || '',
            data.language || 'en',
            'pending',
            data.hasSafetyConsiderations || 'no',   // R: Special materials?
            data.safetyDetails || '',               // S: Special materials details
            memberNames(data.groupMembers)          // T: Group members, readable
        ]);

        // Confirmation email DISABLED to avoid exposing admin's personal email
        // sendConfirmationEmail(data);

        // Update confirmation status
        const lastRow = sheet.getLastRow();
        sheet.getRange(lastRow, 17).setValue('disabled');

        // Notify admins (only on first sign-up, then every 5th)
        const totalSignups = lastRow - 1;
        if (totalSignups === 1 || totalSignups % 5 === 0) {
            notifyAdmins(totalSignups);
        }

        return ContentService.createTextOutput(JSON.stringify({
            status: 'success',
            message: 'Signed up successfully'
        })).setMimeType(ContentService.MimeType.JSON);

    } catch (error) {
        Logger.log('Error: ' + error.message);
        return ContentService.createTextOutput(JSON.stringify({
            status: 'error',
            message: error.message
        })).setMimeType(ContentService.MimeType.JSON);
    }
}

// Handle GET requests
function doGet(e) {
    const params = (e && e.parameter) ? e.parameter : {};
    const action = params.action || null;

    // Stats endpoint — public, returns aggregated counts only
    if (action === 'stats') {
        return jsonOut(getStats());
    }

    // Organizer stats — deeper analytics + visit tracking metrics
    if (action === 'organizer-stats') {
        return jsonOut(getOrganizerStats());
    }

    // Visit tracking — fire-and-forget ping from browsers
    if (action === 'visit') {
        try {
            recordVisit({
                sid: params.vid || params.sid || '',  // "vid": Google rejects a "sid" parameter with a 400
                page: params.page || 'unknown',
                src: params.src || ''
            });
        } catch (err) { /* silent */ }
        return jsonOut({ ok: true });
    }

    // Default health check
    return jsonOut({
        status: 'ok',
        message: 'Capri Science Fair API is running',
        deadline: DEADLINE.toISOString(),
        signups: getSheet().getLastRow() - 1
    });
}

function jsonOut(obj) {
    return ContentService.createTextOutput(JSON.stringify(obj))
        .setMimeType(ContentService.MimeType.JSON);
}

// ===== Frozen final stats (2026.12.07) =====
// Sign-ups are closed, and the Dec 19 purge empties the sheet. freezeStats() saves the final
// totals (counts only, no names) so the site keeps showing them until the next fair.
// To go live again next year: run unfreezeStats() once.
function freezeStats() {
    PropertiesService.getScriptProperties().setProperty('FINAL_STATS', JSON.stringify(computeStats()));
}
function unfreezeStats() {
    PropertiesService.getScriptProperties().deleteProperty('FINAL_STATS');
}

// ===== Aggregated Stats (no PII) =====
function getStats() {
    const frozen = PropertiesService.getScriptProperties().getProperty('FINAL_STATS');
    if (frozen) return Object.assign(JSON.parse(frozen), { final: true });
    return computeStats();
}

function computeStats() {
    const sheet = getSheet();
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) {
        return {
            total: 0, students: 0,
            byGrade: {}, byCategory: {},
            groupCount: 0, individualCount: 0,
            boardsNeeded: 0, powerNeeded: 0,
            languages: { en: 0, es: 0 },
            updatedAt: new Date().toISOString()
        };
    }

    const data = sheet.getRange(2, 1, lastRow - 1, 17).getValues();
    const stats = {
        total: 0,           // total form submissions
        students: 0,        // total students participating (incl. group members)
        byGrade: {},
        byCategory: {},
        groupCount: 0,
        individualCount: 0,
        boardsNeeded: 0,
        powerNeeded: 0,
        languages: { en: 0, es: 0 },
        updatedAt: new Date().toISOString()
    };

    // Each child counts once, even if listed on two projects or as both lead and member
    const seen = {};
    function countStudent(name, grade) {
        const key = normName(name);
        if (key && seen[key]) return;
        if (key) seen[key] = true;
        stats.students++;
        stats.byGrade[grade] = (stats.byGrade[grade] || 0) + 1;
    }

    data.forEach(row => {
        const grade = String(row[2] || 'Unknown');
        const isGroup = String(row[4] || '').toLowerCase() === 'yes';
        const category = String(row[8] || 'uncategorized');
        const needsBoard = String(row[12] || '').toLowerCase() === 'yes';
        const needsPower = String(row[13] || '').toLowerCase() === 'yes';
        const language = String(row[15] || 'en').toLowerCase();
        const members = isGroup ? parseMembers(row[5]) : [];

        stats.total++;
        // A lead entered as "Ava and Isabella" is just the listed members, not one more child
        if (!leadIsMembers(row[1], members)) countStudent(row[1], grade);
        members.forEach(m => countStudent(m.studentName, String(m.grade || grade)));
        stats.byCategory[category] = (stats.byCategory[category] || 0) + 1;

        if (isGroup) {
            stats.groupCount++;
        } else {
            stats.individualCount++;
        }

        if (needsBoard) stats.boardsNeeded++;
        if (needsPower) stats.powerNeeded++;
        if (language === 'es') stats.languages.es++;
        else stats.languages.en++;
    });

    return stats;
}

// ===== Visit Tracking =====
function getVisitsSheet() {
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    let sheet = ss.getSheetByName('Visits');
    if (!sheet) {
        sheet = ss.insertSheet('Visits');
        sheet.getRange(1, 1, 1, 4).setValues([['Timestamp','SessionID','Page','Source']]);
        sheet.getRange(1, 1, 1, 4).setFontWeight('bold').setBackground('#1a6b3c').setFontColor('white');
        sheet.setFrozenRows(1);
    } else if (!sheet.getRange(1, 4).getValue()) {
        // Visits sheet predates source tracking (added 2026-10-20)
        sheet.getRange(1, 4).setValue('Source').setFontWeight('bold').setBackground('#1a6b3c').setFontColor('white');
    }
    return sheet;
}

// Channel label only (e.g. "email", "whatsapp", "www.google.com", "direct"): letters,
// digits, dots and dashes, never starting with a symbol, so it can't act as a formula.
function cleanSource(src) {
    const s = String(src || '').toLowerCase().replace(/[^a-z0-9.\-]/g, '').replace(/^[^a-z0-9]+/, '').slice(0, 60);
    return s || 'direct';
}

function recordVisit(v) {
    const sheet = getVisitsSheet();
    sheet.appendRow([new Date(), v.sid, v.page, cleanSource(v.src)]);
}

// ===== Organizer Stats — deeper analytics =====
function getOrganizerStats() {
    const baseStats = getStats();
    const signupsSheet = getSheet();
    const lastRow = signupsSheet.getLastRow();

    // Daily sign-up trend
    const byDay = {};
    if (lastRow >= 2) {
        const data = signupsSheet.getRange(2, 1, lastRow - 1, 17).getValues();
        data.forEach(row => {
            const ts = row[0];
            if (!ts) return;
            const d = (ts instanceof Date) ? ts : new Date(ts);
            if (isNaN(d.getTime())) return;
            const key = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
            byDay[key] = (byDay[key] || 0) + 1;
        });
    }

    // Visit metrics — count UNIQUE browsers only (one per session ID, ever)
    const visitsSheet = getVisitsSheet();
    const vLast = visitsSheet.getLastRow();
    const visitMetrics = {
        uniqueVisitors: 0,
        firstSeenToday: 0,
        firstSeenLast7Days: 0,
        firstSeenByDay: {},
        bySource: {}  // unique visitors by how their first visit arrived
    };

    if (vLast >= 2) {
        const visits = visitsSheet.getRange(2, 1, vLast - 1, 4).getValues();
        const firstSeen = {}; // sid -> earliest timestamp
        const firstSource = {}; // sid -> source of that earliest visit
        // Families only: browsers that opened the organizer page are the team, and "none"
        // (storage blocked) can't be told apart, so neither counts as a visitor
        const team = {};
        visits.forEach(row => { if (row[2] === 'organizer') team[String(row[1])] = true; });
        visits.forEach(row => {
            const ts = row[0];
            const sid = String(row[1] || '');
            if (!sid || sid === 'none' || team[sid]) return;
            const d = (ts instanceof Date) ? ts : new Date(ts);
            if (isNaN(d.getTime())) return;
            if (!firstSeen[sid] || d < firstSeen[sid]) {
                firstSeen[sid] = d;
                firstSource[sid] = String(row[3] || '') || 'not tracked yet';
            }
        });

        const now = new Date();
        const todayStr = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd');
        const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

        Object.keys(firstSeen).forEach(sid => {
            const d = firstSeen[sid];
            visitMetrics.uniqueVisitors++;
            visitMetrics.bySource[firstSource[sid]] = (visitMetrics.bySource[firstSource[sid]] || 0) + 1;
            const dayKey = Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
            visitMetrics.firstSeenByDay[dayKey] = (visitMetrics.firstSeenByDay[dayKey] || 0) + 1;
            if (dayKey === todayStr) visitMetrics.firstSeenToday++;
            if (d >= sevenDaysAgo) visitMetrics.firstSeenLast7Days++;
        });
    }

    // Conversion rate (sign-ups / unique visitors)
    const conversion = visitMetrics.uniqueVisitors > 0
        ? (baseStats.total / visitMetrics.uniqueVisitors * 100)
        : 0;

    // Days remaining + projected total at current rate
    const now = new Date();
    const daysRemaining = Math.max(0, Math.ceil((DEADLINE - now) / (1000 * 60 * 60 * 24)));
    const daysSinceFirstSignup = (function() {
        const days = Object.keys(byDay).sort();
        if (days.length === 0) return 0;
        const first = new Date(days[0]);
        return Math.max(1, Math.ceil((now - first) / (1000 * 60 * 60 * 24)));
    })();
    const dailyRate = daysSinceFirstSignup > 0 ? baseStats.total / daysSinceFirstSignup : 0;
    const projectedTotal = Math.round(baseStats.total + (dailyRate * daysRemaining));

    // Recommendations — under-represented grades & empty categories
    // Only generate "under-represented" recommendations with enough data (>=7 entries)
    // so we don't say "6 grades under-represented" with 1 sign-up
    const totalGradeEntries = Object.values(baseStats.byGrade).reduce((a, b) => a + b, 0);
    let underGrades = [];
    if (totalGradeEntries >= 7) {
        const expectedPerGrade = totalGradeEntries / 7;
        underGrades = ['K','1','2','3','4','5','6'].filter(g => (baseStats.byGrade[g] || 0) < expectedPerGrade);
    } else {
        // Below threshold — list grades that are completely empty
        underGrades = ['K','1','2','3','4','5','6'].filter(g => !(baseStats.byGrade[g] > 0));
    }

    const allCats = ['sports','food','nature','music','games','rides','space','health','engineering','other']; // organizer.html now computes this itself
    const emptyCats = allCats.filter(c => !(baseStats.byCategory[c] > 0));

    return {
        base: baseStats,
        byDay: byDay,
        visits: visitMetrics,
        conversion: conversion,
        deadline: DEADLINE.toISOString(),
        daysRemaining: daysRemaining,
        dailyRate: dailyRate,
        projectedTotal: projectedTotal,
        recommendations: {
            underGrades: underGrades,
            emptyCategories: emptyCats
        },
        updatedAt: new Date().toISOString()
    };
}

// ===== Confirmation Email =====
function sendConfirmationEmail(data) {
    const isSpanish = data.language === 'es';

    const subject = isSpanish
        ? '✅ Confirmación — Feria de Ciencias de Capri 2026-27'
        : '✅ Confirmed — Capri Science Fair 2026-27';

    const body = isSpanish ? `
¡Hola ${data.parentName}!

¡${data.studentName} está inscrito/a en la Feria de Ciencias de Capri 2026-27!

📋 DETALLES DE SU INSCRIPCIÓN:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Estudiante: ${data.studentName}
Grado: ${data.grade}
Maestro/a: ${data.teacher}
Proyecto: "${data.projectTitle}"
Proyecto en grupo: ${data.isGroup === 'yes' ? 'Sí' : 'No'}
${data.isGroup === 'yes' && data.groupMembers ? 'Miembros del grupo: ' + data.groupMembers : ''}
Necesita tablero: ${data.needBoard === 'yes' ? 'Sí' : 'No'}
Necesita electricidad: ${data.needPower === 'yes' ? 'Sí' : 'No'}

📅 DETALLES DEL EVENTO:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Fecha: Jueves, 19 de noviembre de 2026
Hora: 5:00 PM – 7:00 PM
Lugar: MPR de Capri Elementary

HORARIO:
• 3:00–5:00 PM — Montaje de proyectos en el MPR
• 5:00–7:00 PM — Feria de Ciencias (demostraciones de SD Lab Rats afuera)
• 6:30–7:00 PM — Show de SD Lab Rats en el MPR
• 7:00–7:30 PM — Desmontaje

📌 QUÉ TRAER:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• Su proyecto de ciencias completado
${data.needBoard === 'yes' ? '• Su tablero tríptico (cantidad limitada en la oficina)' : '• Su propio tablero de exhibición'}

📘 GUÍA DE INICIO RÁPIDO:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
¿Necesita ayuda con su proyecto? Nuestra guía tiene ideas de proyectos, consejos para el tablero y más:
https://localhostusr.github.io/capri-science-fair-2026-27/guide.html

🔒 PRIVACIDAD: Su información se utiliza únicamente para coordinar la Feria de Ciencias y se eliminará dentro de los 30 días posteriores al evento.

¿Preguntas? Contacte a Kris Thomson, krisdthomson@gmail.com

¡Nos vemos en la Feria de Ciencias!
Capri Elementary PTA
"¡La Ciencia en la Vida!" 🔬
` : `
Hi ${data.parentName}!

${data.studentName} is signed up for the Capri Science Fair 2026-27!

📋 YOUR SIGN-UP DETAILS:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Student: ${data.studentName}
Grade: ${data.grade}
Teacher: ${data.teacher}
Project: "${data.projectTitle}"
Group project: ${data.isGroup === 'yes' ? 'Yes' : 'No'}
${data.isGroup === 'yes' && data.groupMembers ? 'Group members: ' + data.groupMembers : ''}
Needs board: ${data.needBoard === 'yes' ? 'Yes' : 'No'}
Needs electricity: ${data.needPower === 'yes' ? 'Yes' : 'No'}

📅 EVENT DETAILS:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Date: Thursday, November 19, 2026
Time: 5:00 PM – 7:00 PM
Location: Capri Elementary MPR

SCHEDULE:
• 3:00–5:00 PM — Project set-up in the MPR
• 5:00–7:00 PM — Science Fair (SD Lab Rats demos out front)
• 6:30–7:00 PM — SD Lab Rats show in the MPR
• 7:00–7:30 PM — Teardown

📌 WHAT TO BRING:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• Your completed science project
${data.needBoard === 'yes' ? '• Your tri-fold board (limited supply in the front office)' : '• Your own display board'}

📘 QUICK START GUIDE:
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Need help with your project? Our guide has project ideas, board tips, and more:
https://localhostusr.github.io/capri-science-fair-2026-27/guide.html

🔒 PRIVACY: Your information is used solely to coordinate Science Fair participation and will be deleted within 30 days after the event.

Questions? Contact Kris Thomson, krisdthomson@gmail.com

See you at the Science Fair!
Capri Elementary PTA
"Science in Life!" 🔬
`;

    MailApp.sendEmail({
        to: data.parentEmail,
        subject: subject,
        body: body,
        replyTo: ADMIN_EMAILS[0]
    });
}

// ===== Admin Notification =====
// Only NOTIFY_EMAILS (Chris + Kris) get these, to avoid spamming the rest of the admin list.
function notifyAdmins(count) {
    const subject = `🔬 Science Fair Update: ${count} sign-up${count !== 1 ? 's' : ''}!`;
    const body = `The Capri Science Fair 2026-27 sign-up page has received ${count} registration${count !== 1 ? 's' : ''}.\n\nView all sign-ups in the spreadsheet.`;

    NOTIFY_EMAILS.forEach(email => {
        try {
            MailApp.sendEmail(email, subject, body);
        } catch (e) {
            Logger.log('Could not notify ' + email);
        }
    });
}

// ===== Input cleanup: trim and cap every field (mirrors the form's maxlength) =====
const FIELD_LIMITS = {
    studentName: 80, grade: 4, teacher: 60, isGroup: 3, groupMembers: 2000,
    projectTitle: 120, projectDescription: 1000, category: 40,
    hasSafetyConsiderations: 3, safetyDetails: 500,
    parentName: 80, parentEmail: 120, parentPhone: 30,
    needBoard: 3, needPower: 3, specialNeeds: 500, language: 2
};

function cleanSignup(raw) {
    const out = {};
    Object.keys(FIELD_LIMITS).forEach(k => {
        let v = raw && raw[k] != null ? String(raw[k]).trim() : '';
        // A leading = + - @ would be treated as a formula by Sheets; neutralize it
        if (/^[=+\-@]/.test(v) && k !== 'groupMembers') v = "'" + v;
        out[k] = v.slice(0, FIELD_LIMITS[k]);
    });
    return out;
}

// ===== Privacy: delete all sign-up data after the fair =====
// The sign-up page promises "All sign-up data will be deleted within 30 days after the event."
// Fair: Thu Nov 19, 2026. Purge on/after Dec 19, 2026.
// ONE-TIME SETUP (Chris): in the Apps Script editor, pick installPurgeTrigger in the function
// dropdown and click Run. It adds a daily check that clears the data once that date arrives.
const PURGE_ON = new Date('2026-12-07T00:00:00');  // moved up from Dec 19 by Chris, 2026.12.07

function purgeAfterFair() {
    if (new Date() < PURGE_ON) return;  // never before the promised date
    if (!PropertiesService.getScriptProperties().getProperty('FINAL_STATS')) freezeStats();  // keep the totals on the site
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    ['Sign-Ups 2026-27', 'Withdrawn', 'Visits'].forEach(name => {
        const sh = ss.getSheetByName(name);
        if (sh && sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1);  // keep the header row
    });
    // Done: remove the trigger so it doesn't keep running
    ScriptApp.getProjectTriggers()
        .filter(t => t.getHandlerFunction() === 'purgeAfterFair')
        .forEach(t => ScriptApp.deleteTrigger(t));
}

function installPurgeTrigger() {
    ScriptApp.getProjectTriggers()
        .filter(t => t.getHandlerFunction() === 'purgeAfterFair')
        .forEach(t => ScriptApp.deleteTrigger(t));
    ScriptApp.newTrigger('purgeAfterFair').timeBased().everyDays(1).atHour(6).create();
}

// ===== Group members =====
function parseMembers(json) {
    try {
        const list = JSON.parse(json || '[]');
        return Array.isArray(list) ? list.filter(m => m && m.studentName) : [];
    } catch (e) { return []; }
}

function normName(name) {
    return String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// True when every part of a lead name like "Ava and Isabella" is a member's first name
function leadIsMembers(lead, members) {
    const parts = normName(lead).split(/\s*(?:,|&|\band\b|\by\b)\s*/).filter(Boolean);
    if (parts.length < 2) return false;
    const firsts = members.map(m => normName(m.studentName).split(' ')[0]);
    return parts.every(p => firsts.indexOf(p) !== -1);
}

// Column T: "Vivian Castille (grade 2), Chloe Campbell (grade 2)"
function memberNames(json) {
    const s = parseMembers(json)
        .map(m => String(m.studentName).trim() + (m.grade ? ' (grade ' + m.grade + ')' : ''))
        .join(', ');
    return /^[=+\-@]/.test(s) ? "'" + s : s;
}

// ONE-TIME (2026-11-12): run once from the editor. Adds the readable group-members column T
// for existing rows and gives 7 blank/"other" sign-ups their matching category.
// Safe to run again: it only fills T and only changes categories that are still blank or "other".
function cleanupOnce() {
    const sheet = getSheet();
    const last = sheet.getLastRow();
    sheet.getRange(1, 20).setValue('Group Members (names)').setFontWeight('bold');
    if (last < 2) return;
    const rows = sheet.getRange(2, 1, last - 1, 9).getValues();
    sheet.getRange(2, 20, last - 1, 1).setValues(rows.map(r => [memberNames(r[5])]));

    const fixes = [
        ['Dakota white',      'Growing Gummy Bears',                            'food'],
        ['Sloane hargrave',   'Growing gummy bears',                            'food'],
        ['Jaxon Cooper',      'Which Candy Creates the Highest Explosion',      'food'],
        ['Ariela Nudel',      'Rainbow Swirl Milk',                             'food'],
        ['Finn mccue',        'Homemade desalination (remove salt from water)', 'nature'],
        ['Ada Spoor',         'Mud to Magic Water Filter',                      'nature'],
        ['Sloane Valenzuela', 'Color absorption to white flower',               'nature']
    ];
    let changed = 0;
    rows.forEach((r, i) => {
        const cat = String(r[8]).trim().toLowerCase();
        fixes.forEach(([name, title, newCat]) => {
            if (String(r[1]).trim() === name && String(r[6]).trim() === title && (cat === '' || cat === 'other')) {
                sheet.getRange(i + 2, 9).setValue(newCat);
                changed++;
            }
        });
    });
    Logger.log('Group names filled for ' + (last - 1) + ' rows; categories changed: ' + changed + ' of 7');
}

// ===== Helpers =====
function getSheet() {
    // Lock to specific spreadsheet ID — no searching by name
    const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
    return ss.getSheetByName('Sign-Ups 2026-27');
}
