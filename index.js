const express = require("express");
const fs = require("fs");
const XLSX = require("xlsx");
const { Pool } = require("pg");

for (const name of ["DATABASE_URL", "BALE_BOT_TOKEN"]) {
    if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`);
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

const TOKEN = process.env.BALE_BOT_TOKEN;
const ADMIN_IDS = [2106641482,1457459869, 2103289403, 1839690884, 1962118548, 581204432, 1076253745, 722717260, 743135458];
const BLOCKED_IDS = [1315829939, 2070079755];
const API = `https://tapi.bale.ai/bot${TOKEN}`;
const PORT = Number(process.env.PORT || 3000);

let users = {};
const BACK = "back";

const app = express();
app.use(express.json());
app.get('/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok' });
    } catch {
        res.status(503).json({ status: 'unavailable' });
    }
});

const MAIN_MENU_KEYBOARD = {
    keyboard: [
        [{ text: "📝 ثبت رزرو جدید" }],
        [{ text: "📅 رزروهای من" }, { text: "🗑 لغو رزروها" }],
        [{ text: "🚩 همیاری پویش" }, { text: "↩️ انصراف از همیاری" }]
    ],
    resize_keyboard: true
};

// ---------- توابع کمکی برای تاریخ شمسی ----------
const PERSIAN_MONTHS = ["فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور", "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"];

function persianToEnglish(str) {
    return str.replace(/[۰-۹]/g, d => d.charCodeAt(0) - 1776);
}

function getDaySortKey(dayStr) {
    const converted = persianToEnglish(dayStr);
    const parts = converted.trim().split(" ");
    const day = parseInt(parts[1]) || 0;
    const monthIndex = PERSIAN_MONTHS.indexOf(parts[2]);
    return monthIndex * 100 + day;
}

function timeToMinutes(t) {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
}

// ---------- توابع یادآوری (بدون نیاز به کتابخانه خارجی) ----------
function getStartTime(timeStr) {
    return timeStr.split(" - ")[0];
}

function getEndTime(timeStr) {
    return timeStr.split(" - ")[1];
}

// ساخت مپ بین عنوان روز شمسی (مثل "سه‌شنبه ۸ اردیبهشت") و شیء Date میلادی برای ۱۴ روز آینده (کافی است)
function buildPersianDateMap() {
    const map = new Map();
    const today = new Date();
    for (let i = 0; i <= 14; i++) {
        const d = new Date(today);
        d.setDate(today.getDate() + i);
        const persianLabel = d.toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
        map.set(persianLabel, d);
    }
    return map;
}

function groupConsecutiveSlots(reservationsList) {
    if (!reservationsList.length) return [];
    const sorted = [...reservationsList].sort((a, b) =>
        timeToMinutes(getStartTime(a.time)) - timeToMinutes(getStartTime(b.time))
    );
    const groups = [];
    let currentGroup = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
        const prevEnd = getEndTime(currentGroup[currentGroup.length - 1].time);
        const currStart = getStartTime(sorted[i].time);
        if (prevEnd === currStart) {
            currentGroup.push(sorted[i]);
        } else {
            groups.push(currentGroup);
            currentGroup = [sorted[i]];
        }
    }
    groups.push(currentGroup);
    return groups;
}

async function checkAndSendReminders() {
    console.log("🕒 Checking for reminders...");
    try {
        const todayLabel = new Date().toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
        const todayKey = getDaySortKey(todayLabel);
        const { rows: allReservations } = await pool.query(
            "SELECT * FROM reservations WHERE reminder_sent = FALSE"
        );
        const activeReservations = allReservations.filter(r => getDaySortKey(r.day) >= todayKey);
        if (activeReservations.length === 0) return;

        const persianDateMap = buildPersianDateMap();
        const groupedByUserDay = new Map();
        for (const res of activeReservations) {
            const key = `${res.chat_id}_${res.day}`;
            if (!groupedByUserDay.has(key)) groupedByUserDay.set(key, []);
            groupedByUserDay.get(key).push(res);
        }

        const now = new Date();
        const remindersToSend = [];

        for (const [key, reservationsList] of groupedByUserDay.entries()) {
            const chatId = parseInt(key.split("_")[0]);
            const day = key.split("_")[1];
            const groups = groupConsecutiveSlots(reservationsList);

            for (const group of groups) {
                const firstSlot = group[0];
                const slotDate = persianDateMap.get(firstSlot.day);
                if (!slotDate) continue;
                const [hour, minute] = getStartTime(firstSlot.time).split(":").map(Number);
                const slotDateTime = new Date(slotDate);
                slotDateTime.setHours(hour, minute, 0, 0);

                const diffMs = slotDateTime - now;
                const sixHoursMs = 6 * 60 * 60 * 1000;
                // شرط جدید: هر زمان که کمتر یا مساوی 6 ساعت به نوبت مانده باشد (و هنوز نگذشته باشد)
                if (diffMs <= sixHoursMs && diffMs > 0) {
                    const timesText = group.map(g => getStartTime(g.time)).join(" و ");
                    let reminderText = `⏰ یادآوری نوبت پرچمداری\n\n`;
                    reminderText += `شما در تاریخ ${firstSlot.day} ساعت ${timesText} نوبت دارید.\n`;
                    reminderText += `لطفاً حضور به موقع را به خاطر داشته باشید.\n\n🔰 منتظر شما هستیم.\n\n📍میدان ولیعصر، روبه‌روی دیوارنگاره`;
                    reminderText += `\n\nبرای ارتباط با ادمین:\n@parchamdar_admin`;
                    remindersToSend.push({
                        chatId,
                        groupIds: group.map(g => g.id),
                        text: reminderText
                    });
                }
            }
        }

        for (const item of remindersToSend) {
            try {
                await sendMessage(item.chatId, item.text);
                await pool.query(
                    "UPDATE reservations SET reminder_sent = TRUE WHERE id = ANY($1::int[])",
                    [item.groupIds]
                );
                console.log(`✅ Reminder sent to ${item.chatId} for slots: ${item.groupIds}`);
            } catch (err) {
                console.error(`Failed to send reminder to ${item.chatId}:`, err);
            }
        }
    } catch (err) {
        console.error("Error in checkAndSendReminders:", err);
    }
}

// ---------- دیتابیس ----------
async function loadReservations() {
    const { rows } = await pool.query("SELECT * FROM reservations");
    const result = {};
    for (const row of rows) {
        if (!result[row.day]) result[row.day] = [];
        result[row.day].push({
            id: row.id,
            time: row.time,
            name: row.name,
            phone: row.phone,
            chatId: Number(row.chat_id)
        });
    }
    return result;
}

async function addReservation(day, time, name, phone, chatId) {
    try {
        await pool.query(
            "INSERT INTO reservations (day, time, name, phone, chat_id, reminder_sent) VALUES ($1, $2, $3, $4, $5, FALSE)",
            [day, time, name, phone, chatId]
        );
        return true;
    } catch (err) {
        if (err.code === "23505") return false;
        throw err;
    }
}

async function deleteReservation(day, time, chatId) {
    await pool.query(
        "DELETE FROM reservations WHERE day=$1 AND time=$2 AND chat_id=$3",
        [day, time, chatId]
    );
}

async function addFlagbearer(name, phone, chatId) {
    await pool.query(
        "INSERT INTO flagbearers (name, phone, chat_id) VALUES ($1, $2, $3)",
        [name, phone, chatId]
    );
}

async function loadFlagbearers() {
    const { rows } = await pool.query("SELECT * FROM flagbearers ORDER BY id ASC");
    return rows;
}

async function getUserActiveReservationCount(chatId) {
    const todayLabel = new Date().toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
    const todayKey = getDaySortKey(todayLabel);
    const { rows } = await pool.query("SELECT day FROM reservations WHERE chat_id = $1", [chatId]);
    let active = 0;
    for (const row of rows) {
        if (getDaySortKey(row.day) >= todayKey) active++;
    }
    return active;
}

// ---------- WEBHOOK ----------
app.post("/webhook", async (req, res) => {
    res.sendStatus(200);
    const update = req.body;
    try {
        if (update.message) await handleMessage(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
    } catch (err) {
        console.error("Error handling update:", err);
    }
});

// ---------- مدیریت پیام‌ها ----------
async function handleMessage(message) {
    const chatId = message.chat.id;
    if (BLOCKED_IDS.includes(Number(chatId))) {
        console.log(`Blocked user ${chatId} tried to send a message.`);
        return;
    }
    const text = message.text;

    await pool.query(`INSERT INTO bot_users (chat_id) VALUES ($1) ON CONFLICT DO NOTHING`, [chatId]);

    if (!users[chatId]) users[chatId] = { step: "start" };
    let user = users[chatId];

    // همیاری
    if (text === "🚩 همیاری پویش") {
        user.step = "flagbearer_get_name";
        sendMessage(chatId, "🔰 این پرچم، با همت و ایفای نقش مردم در دو عنوان پرچم‌دار و همیار پویش، ۲۴ ساعته در اهتزاز می‌ماند؛\n\n🔸هر پرچم‌دار می‌آید، پرچم را تحویل می‌گیرد، دقایقی آن را بدست میگیرد و سپس آن را به نفر بعد می‌سپارد تا این روایت ادامه پیدا کند.\nاما پشت این استمرار، همیاران پویش ایستاده‌اند؛ کسانی که کنار استیج پرچم حضور دارند، راهنما و پاسخگوی مردم و پرچم‌دارها هستند و کمک می‌کنند پرچم حتی برای یک لحظه پایین نیاید.\n همیار پویش بودن یعنی ایستادن پای استمرار یک حرکت مردمی.\n\n🔹اگر دوست دارید در استمرار این اهتزاز مردمی پرچم سهمی داشته باشید و کمک کنید این پرچم بی‌وقفه در اهتزاز بماند، می‌توانید به عنوان همیار پویش نیز همراه ما باشید و نام و نام‌خانوادگی خود را وارد کنید، ما در اولین فرصت با شما تماس میگیریم.", {
            reply_markup: JSON.stringify({ remove_keyboard: true })
        });
        return;
    }

    // دستورات ادمین
    if (text === "/list" && ADMIN_IDS.includes(Number(chatId))) {
        const reservationsNow = await loadReservations();
        if (Object.keys(reservationsNow).length === 0) {
            sendMessage(chatId, "هیچ رزروی ثبت نشده");
            return;
        }
        const todayLabel = new Date().toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
        const todayKey = getDaySortKey(todayLabel);
        const sortedDays = Object.keys(reservationsNow)
            .filter(day => getDaySortKey(day) >= todayKey)
            .sort((a, b) => getDaySortKey(b) - getDaySortKey(a));
        if (sortedDays.length === 0) {
            sendMessage(chatId, "هیچ رزروی برای امروز یا روزهای آینده وجود ندارد");
            return;
        }
        for (let day of sortedDays) {
            if (reservationsNow[day].length === 0) continue;
            let output = `📅 ${day}\n\n`;
            let groupedUsers = {};
            reservationsNow[day].forEach(r => {
                const key = r.chatId;
                if (!groupedUsers[key]) {
                    groupedUsers[key] = { name: r.name, phone: r.phone, times: [] };
                }
                groupedUsers[key].times.push(r.time);
            });
            for (let key in groupedUsers) {
                let u = groupedUsers[key];
                u.times.sort((a, b) => timeToMinutes(a) - timeToMinutes(b));
                output += `👤 ${u.name} - ${u.phone}\n`;
                u.times.forEach(t => { output += `   ⏰ ${t}\n`; });
                output += "\n";
            }
            await sendMessage(chatId, output);
        }
        return;
    }

    if (text === "/list2" && ADMIN_IDS.includes(Number(chatId))) {
        const reservationsNow = await loadReservations();
        const todayLabel = new Date().toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
        const todayKey = getDaySortKey(todayLabel);
        const sortedDays = Object.keys(reservationsNow)
            .filter(day => getDaySortKey(day) >= todayKey)
            .sort((b, a) => getDaySortKey(a) - getDaySortKey(b));
        if (sortedDays.length === 0) {
            sendMessage(chatId, "هیچ رزروی برای امروز یا روزهای آینده وجود ندارد");
            return;
        }
        for (let day of sortedDays) {
            let output = `📅 ${day}\n\n`;
            const booked = reservationsNow[day] || [];
            for (let h = 0; h < 24; h++) {
                const next = (h + 1) % 24;
                const t1 = `${pad(h)}:00 - ${pad(h)}:30`;
                const t2 = `${pad(h)}:30 - ${pad(next)}:00`;
                const r1 = booked.find(r => r.time === t1);
                const r2 = booked.find(r => r.time === t2);
                output += `⏰ ${t1}\n`;
                output += r1 ? `👤 ${r1.name} - ${r1.phone}\n` : `⬜ رزرو نشده\n`;
                output += `⏰ ${t2}\n`;
                output += r2 ? `👤 ${r2.name} - ${r2.phone}\n` : `⬜ رزرو نشده\n`;
            }
            await sendMessage(chatId, output);
        }
        return;
    }

    if (text === "/restart" && ADMIN_IDS.includes(Number(chatId))) {
        user.step = "main_menu";
        users[chatId] = { step: "main_menu" };
        sendMessage(chatId, "♻️ ربات ری‌استارت شد ✅", {
            reply_markup: JSON.stringify(MAIN_MENU_KEYBOARD)
        });
        return;
    }

    if (text === "/excel" && ADMIN_IDS.includes(Number(chatId))) {
        const reservationsNow = await loadReservations();
        let data = [];
        for (let day in reservationsNow) {
            reservationsNow[day].forEach(r => {
                data.push({ day, time: r.time, name: r.name, phone: r.phone });
            });
        }
        if (data.length === 0) {
            sendMessage(chatId, "هیچ داده‌ای برای اکسل وجود ندارد");
            return;
        }
        const ws = XLSX.utils.json_to_sheet(data);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, "Reservations");
        const excelPath = "/tmp/reservations.xlsx";
        XLSX.writeFile(wb, excelPath);
        sendMessage(chatId, "در حال ارسال فایل اکسل... ⏳");
        sendDocument(chatId, excelPath);
        return;
    }

    if (text === "/hamrah" && ADMIN_IDS.includes(Number(chatId))) {
        const list = await loadFlagbearers();
        if (list.length === 0) {
            sendMessage(chatId, "هیچ داوطلبی ثبت‌نام نکرده است ❌");
            return;
        }
        const CHUNK_SIZE = 20;
        const total = list.length;
        let start = 0;
        let part = 1;
        const totalParts = Math.ceil(total / CHUNK_SIZE);
        while (start < total) {
            let output = `🚩 لیست داوطلبان همیاری (بخش ${part} از ${totalParts}):\n\n`;
            const end = Math.min(start + CHUNK_SIZE, total);
            for (let i = start; i < end; i++) {
                const r = list[i];
                output += `${i + 1}. 👤 ${r.name}\n   📞 ${r.phone}\n\n`;
            }
            await sendMessage(chatId, output);
            start = end;
            part++;
        }
        return;
    }

    if (text === "/start") {
        user.step = "main_menu";
        sendMessage(chatId, "سلام 👋\nبه ربات رزرو پرچمداری در *میدان ولیعصر* خوش آمدید. لطفاً یک گزینه را انتخاب کنید:", {
            reply_markup: JSON.stringify(MAIN_MENU_KEYBOARD)
        });
        return;
    }

    if (text === "/send" && ADMIN_IDS.includes(Number(chatId))) {
        user.step = "admin_broadcast";
        sendMessage(chatId, "✏️ پیام خود را بنویسید:\n\n(برای لغو /cancel را بزنید)");
        return;
    }

    if (user.step === "admin_broadcast") {
        if (text === "/cancel") {
            user.step = "main_menu";
            sendMessage(chatId, "❌ ارسال لغو شد.", { reply_markup: JSON.stringify(MAIN_MENU_KEYBOARD) });
            return;
        }
        user.broadcastMessage = text;
        user.step = "admin_broadcast_confirm";
        sendMessage(chatId, `📋 پیام شما:\n\n${text}\n\n─────────────────\nچه کاری انجام دهم؟`, {
            reply_markup: JSON.stringify({
                inline_keyboard: [
                    [{ text: "🧪 ارسال آزمایشی به دوستان", callback_data: "broadcast_test" }],
                    [{ text: "📢 ارسال به همه کاربران", callback_data: "broadcast_all" }],
                    [{ text: "❌ لغو", callback_data: "broadcast_cancel" }]
                ]
            })
        });
        return;
    }

    // منوی اصلی
    if (user.step === "main_menu") {
        if (text === "📝 ثبت رزرو جدید") {
            user.step = "get_phone";
            sendMessage(chatId, "شماره‌تون رو ارسال یا تایپ کنید:", {
                reply_markup: JSON.stringify({
                    keyboard: [[{ text: "ارسال شماره 📱", request_contact: true }]],
                    resize_keyboard: true
                })
            });
            return;
        }
        if (text === "↩️ انصراف از همیاری") {
            const { rows } = await pool.query("SELECT * FROM flagbearers WHERE chat_id=$1", [chatId]);
            if (rows.length === 0) {
                sendMessage(chatId, "شما در لیست همیاری ثبت‌نام نکرده‌اید ❌");
                return;
            }
            let keyboard = [];
            rows.forEach((r) => {
                keyboard.push([{
                    text: `❌ ${r.name} - ${r.phone}`,
                    callback_data: `cancelflag_${r.id}`
                }]);
            });
            keyboard.push([{ text: "🔙 بازگشت به منو", callback_data: "menu" }]);
            sendMessage(chatId, "کدام مورد را می‌خواهید حذف کنید؟ 👇", {
                reply_markup: JSON.stringify({ inline_keyboard: keyboard })
            });
            return;
        }
        if (text === "📅 رزروهای من") {
            let myRes = "📅 لیست رزروهای شما:\n\n";
            let hasRes = false;
            for (let day in reservations) {
                let userBookings = reservations[day].filter(r => Number(r.chatId) === Number(chatId));
                if (userBookings.length > 0) {
                    hasRes = true;
                    myRes += `🗓 ${day}:\n`;
                    let times = userBookings.map(r => r.time).sort();
                    times.forEach(t => { myRes += `   ⏰ ${t}\n`; });
                    myRes += "\n";
                }
            }
            if (!hasRes) myRes = "شما هنوز هیچ رزروی ثبت نکرده‌اید ❌";
            sendMessage(chatId, myRes);
            return;
        }
        if (text === "🗑 لغو رزروها" || text === "🗑 لغو رزرو") {
            let myRes = [];
            for (let day in reservations) {
                reservations[day].forEach(r => {
                    if (Number(r.chatId) === Number(chatId)) {
                        myRes.push({ day: day, time: r.time });
                    }
                });
            }
            if (myRes.length === 0) {
                sendMessage(chatId, "شما هیچ رزروی برای لغو ندارید ❌");
                return;
            }
            user.cancelList = myRes;
            let keyboard = [];
            myRes.forEach((res, index) => {
                keyboard.push([{ text: `❌ ${res.day} - ${res.time}`, callback_data: `cancel_${index}` }]);
            });
            keyboard.push([{ text: "🔙 بازگشت به منو", callback_data: "menu" }]);
            sendMessage(chatId, "کدام رزرو را می‌خواهید لغو کنید؟ 👇\n(برای حذف، روی دکمه آن کلیک کنید)", {
                reply_markup: JSON.stringify({ inline_keyboard: keyboard })
            });
            return;
        }
    }

    // دریافت شماره و نام
    if (user.step === "get_phone") {
        let phone = message.contact ? message.contact.phone_number : text;
        phone = phone.replace(/\D/g, "");
        if (phone.startsWith("98")) phone = "0" + phone.slice(2);
        else if (!phone.startsWith("0")) phone = "0" + phone;
        user.phone = phone;
        user.step = "get_name";
        sendMessage(chatId, "نام و نام خانوادگی‌تون رو وارد کنید:", {
            reply_markup: JSON.stringify({ remove_keyboard: true })
        });
        return;
    }
    if (user.step === "get_name") {
        user.name = text;
        user.step = "get_day";
        sendInlineDays(chatId);
        return;
    }
    if (user.step === "flagbearer_get_name") {
        user.flagName = text;
        user.step = "flagbearer_get_phone";
        sendMessage(chatId, "ممنون 🙏\nلطفاً شماره تماس خود را وارد یا ارسال کنید:", {
            reply_markup: JSON.stringify({
                keyboard: [[{ text: "ارسال شماره 📱", request_contact: true }]],
                resize_keyboard: true
            })
        });
        return;
    }
    if (user.step === "flagbearer_get_phone") {
        let phone = message.contact ? message.contact.phone_number : text;
        phone = phone.replace(/\D/g, "");
        if (phone.startsWith("98")) phone = "0" + phone.slice(2);
        else if (!phone.startsWith("0")) phone = "0" + phone;
        user.flagPhone = phone;
        user.step = "main_menu";
        sendMessage(chatId, `*آیین‌نامه همیاران پویش میدان ولیعصر*

این پویش با هدف خلق تجربه‌ای مردمی، محترمانه و انسانی حول ارزش‌های مشترک ملی شکل گرفته است.
رفتار و گفتار ما همیاران پویش، بخشی از تصویر کلی این پویش است؛ بنابراین رعایت اصول زیر برای همه ما ضروری است.

*۱. گشاده‌رویی و برخورد محترمانه*
همیاران پویش موظف‌اند در تعامل با مردم، همیاران پویش و رهگذران، با *روی خوش، آرامش و احترام* برخورد کنند.
لحن دوستانه و محترم، بخشی از هویت این پویش است.

*۲. عدم تذکر درباره پوشش افراد*
در این پویش، همیاران پویش مسئول یا مجاز به *تذکر درباره حجاب یا پوشش* افراد نیستند.
مبنای تعامل ما، احترام و حفظ فضای آرام و ثبت یک تجربه ملی برای همه مخاطبان است.

*۳. پرهیز از ورود به بحث‌های سیاسی*
همیاران پویش نباید وارد *بحث، مجادله یا اظهار نظر سیاسی* شوند.
در صورت مواجهه با پرسش‌ها یا گفتگوهای سیاسی، گفتگو باید با آرامش و احترام، بدون ورود به موضع‌گیری یا مجادله ادامه پیدا کند و به فضای اصلی پویش که مبتنی بر *اتحاد حول ارزش مشترک ملی* است، بازگردد.

*۴. حفظ واکنش مثبت و کنترل هیجانی*
در مواجهه با نقد، کنایه، بی‌احترامی یا رفتار نامناسب، پاسخ همیاران پویش باید *آرام، محترمانه و بدون تنش* باشد.
درگیری لفظی، واکنش تند یا مقابله مستقیم، خلاف چارچوب رفتاری پویش است.

*۵. آراستگی ظاهری*
همیاران پویش لازم است با *ظاهر مرتب، تمیز و آراسته* در محل حضور پیدا کنند.
آراستگی ظاهری، بخشی از احترام به مخاطبان و پویش محسوب می‌شود.

*۶. عدم ترک محل بدون هماهنگی*
ترک محل استقرار، بدون *هماهنگی قبلی* مجاز نیست.
پایداری و استمرار پویش، وابسته به *تحویل منظم و مسئولانه نوبت‌ها* ست.

*۷. معرفی و روایت پروژه*
در صورت پرسش درباره هویت مجموعه، روایت ما به این شرح است:

«ما جمعی از دوستان و دغدغه‌مندهایی هستیم که می‌خواستیم یک کار اثرگذار انجام دهیم؛ کاری مبتنی بر خلق تجربه‌ای حول ارزش‌های مهم و مشترکمان، در مسیر گفتگو و تجربه، به ایده این پویش رسیدیم و برای اجرای بهتر آن تلاش کردیم که از همراهی و حمایت‌های هم‌راستا با اهداف و ارزش‌هایمان بهره‌مند شویم.»

*اصل کلی*
هدف این پویش، ساختن تجربه‌ای *محترمانه، آرام و مردمی* حول یک ارزش مشترک ملی است؛ بنابراین انتظار می‌رود رفتار هر همیار پویش در حفظ و تقویت این فضا باشد.`, {
            reply_markup: JSON.stringify(MAIN_MENU_KEYBOARD),
            parse_mode: "Markdown"
        });
        await addFlagbearer(user.flagName, user.flagPhone, chatId);
        for (const adminId of ADMIN_IDS) {
            await sendMessage(adminId, `🚩 داوطلب جدید همیاری:\n👤 ${user.flagName}\n📞 ${user.flagPhone}`);
        }
    }
}

// ---------- مدیریت دکمه‌های شیشه‌ای ----------
async function handleCallback(cb) {
    const chatId = cb.message.chat.id;
    if (BLOCKED_IDS.includes(Number(chatId))) return;
    const messageId = cb.message.message_id;
    const data = cb.data;
    let user = users[chatId];
    if (!user) return;

    if (data === "menu") {
        user.step = "main_menu";
        answerCallback(cb.id, "بازگشت به منوی اصلی...");
        editMessage(chatId, messageId, "به منوی اصلی برگشتیم 👇", { inline_keyboard: [] });
        sendMessage(chatId, "لطفاً یک گزینه را انتخاب کنید:", {
            reply_markup: JSON.stringify(MAIN_MENU_KEYBOARD)
        });
        return;
    }

    if (data.startsWith("cancel_")) {
        const index = parseInt(data.replace("cancel_", ""));
        if (!user.cancelList || !user.cancelList[index]) {
            answerCallback(cb.id, "خطا! لطفاً دوباره از منو «لغو رزروها» را انتخاب کنید.");
            return;
        }
        const target = user.cancelList[index];
        await deleteReservation(target.day, target.time, chatId);
        if (reservations[target.day]) {
            reservations[target.day] = reservations[target.day].filter(
                r => !(Number(r.chatId) === Number(chatId) && r.time === target.time)
            );
        }
        user.cancelList.splice(index, 1);
        let keyboard = [];
        user.cancelList.forEach((res, newIndex) => {
            keyboard.push([{ text: `❌ ${res.day} - ${res.time}`, callback_data: `cancel_${newIndex}` }]);
        });
        keyboard.push([{ text: "🔙 بازگشت به منو", callback_data: "menu" }]);
        if (user.cancelList.length === 0) {
            editMessage(chatId, messageId, `✅ رزرو "${target.day} - ${target.time}" با موفقیت لغو شد.\n\nشما دیگر هیچ رزروی ندارید.`, { inline_keyboard: [[{ text: "🔙 بازگشت به منو", callback_data: "menu" }]] });
        } else {
            editMessage(chatId, messageId, `✅ رزرو "${target.day} - ${target.time}" لغو شد.\n\nیکی دیگر را انتخاب کنید:`, { inline_keyboard: keyboard });
        }
        answerCallback(cb.id, "لغو شد ✅");
        return;
    }

    if (data === "broadcast_cancel") {
        user.step = "main_menu";
        user.broadcastMessage = null;
        answerCallback(cb.id, "لغو شد");
        editMessage(chatId, messageId, "❌ ارسال لغو شد.", { inline_keyboard: [] });
        return;
    }
    if (data === "broadcast_test") {
        const TEST_IDS = ADMIN_IDS;
        answerCallback(cb.id, "در حال ارسال آزمایشی...");
        editMessage(chatId, messageId, "🧪 در حال ارسال به کاربران آزمایشی...", { inline_keyboard: [] });
        let success = 0, fail = 0;
        for (const id of TEST_IDS) {
            try {
                await sendMessage(id, user.broadcastMessage, { parse_mode: "Markdown" });
                success++;
            } catch (err) { fail++; }
            await new Promise(r => setTimeout(r, 50));
        }
        sendMessage(chatId, `✅ ارسال آزمایشی تمام شد!\n\nحالا چه کاری انجام دهم؟`, {
            reply_markup: JSON.stringify({
                inline_keyboard: [
                    [{ text: "📢 ارسال به همه کاربران", callback_data: "broadcast_all" }],
                    [{ text: "✏️ ویرایش پیام", callback_data: "broadcast_edit" }],
                    [{ text: "❌ لغو", callback_data: "broadcast_cancel" }]
                ]
            })
        });
        return;
    }
    if (data === "broadcast_edit") {
        user.step = "admin_broadcast";
        user.broadcastMessage = null;
        answerCallback(cb.id, "");
        editMessage(chatId, messageId, "✏️ پیام جدید را بنویسید:", { inline_keyboard: [] });
        return;
    }
    if (data === "broadcast_all") {
        answerCallback(cb.id, "در حال ارسال...");
        editMessage(chatId, messageId, "📤 در حال ارسال به همه کاربران...", { inline_keyboard: [] });
        const { rows } = await pool.query("SELECT chat_id FROM bot_users");
        let success = 0, fail = 0;
        for (const row of rows) {
            try {
                await sendMessage(row.chat_id, user.broadcastMessage, { parse_mode: "Markdown" });
                success++;
            } catch (err) { fail++; }
            await new Promise(r => setTimeout(r, 50));
        }
        user.step = "main_menu";
        user.broadcastMessage = null;
        sendMessage(chatId, `✅ ارسال به همه تمام شد!`, {
            reply_markup: JSON.stringify(MAIN_MENU_KEYBOARD)
        });
        return;
    }

    if (data === BACK) {
        if (user.step === "get_time") {
            user.step = "get_day";
            user.times = [];
            delete user.activeCount;
            editMessage(chatId, messageId, "لطفاً یک روز رو انتخاب کنید.", { inline_keyboard: buildDays() });
            return;
        }
        if (user.step === "get_day") {
            user.step = "get_name";
            editMessage(chatId, messageId, "لطفاً نام و نام خانوادگی‌تون رو وارد کنید.", { inline_keyboard: [] });
            return;
        }
    }

    if (data.startsWith("day_")) {
        user.day = data.replace("day_", "");
        user.times = [];
        user.step = "get_time";
        delete user.activeCount;
        editMessage(chatId, messageId, "لطفاً یک یا چند بازه زمانی رو انتخاب کنید👇", { inline_keyboard: getTimesInline(user.day) });
        return;
    }

    if (data.startsWith("cancelflag_")) {
        const id = parseInt(data.replace("cancelflag_", ""));
        await pool.query("DELETE FROM flagbearers WHERE id=$1 AND chat_id=$2", [id, chatId]);
        answerCallback(cb.id, "حذف شد ✅");
        const { rows } = await pool.query("SELECT * FROM flagbearers WHERE chat_id=$1", [chatId]);
        if (rows.length === 0) {
            editMessage(chatId, messageId, "✅ ثبت‌نام شما از لیست همیاری حذف شد.\nامیدواریم در فرصت دیگری بتوانیم روی همراهی شما حساب کنیم 🙏", { inline_keyboard: [] });
            return;
        }
        let keyboard = [];
        rows.forEach((r) => {
            keyboard.push([{ text: `❌ ${r.name} - ${r.phone}`, callback_data: `cancelflag_${r.id}` }]);
        });
        keyboard.push([{ text: "🔙 بازگشت به منو", callback_data: "menu" }]);
        editMessage(chatId, messageId, "کدام مورد را می‌خواهید حذف کنید؟ 👇", { inline_keyboard: keyboard });
        return;
    }

    if (user.step === "get_time") {
        const isAdmin = ADMIN_IDS.includes(Number(chatId));
        let activeCount = 0;
        let remainingSlots = 999;
        if (!isAdmin) {
            activeCount = user.activeCount;
            if (activeCount === undefined) {
                activeCount = await getUserActiveReservationCount(chatId);
                user.activeCount = activeCount;
            }
            remainingSlots = Math.max(0, 4 - activeCount);
        }

        if (data === "confirm") {
            if (!user.times || user.times.length === 0) {
                answerCallback(cb.id, "حداقل یک بازه زمانی انتخاب کنید ❗");
                return;
            }
            if (!isAdmin && activeCount + user.times.length > 4) {
                answerCallback(cb.id, `❌ شما در حال حاضر ${activeCount} رزرو فعال دارید و حداکثر می‌توانید ${remainingSlots} رزرو جدید ثبت کنید.`);
                await editMessage(chatId, messageId, `❌ شما در حال حاضر ${activeCount} رزرو فعال دارید و حداکثر می‌توانید ${remainingSlots} رزرو جدید ثبت کنید.`, { inline_keyboard: getTimesInline(user.day) });
                return;
            }

            const currentReservations = await loadReservations();
            const conflictingTimes = user.times.filter(t =>
                (currentReservations[user.day] || []).some(r => r.time === t)
            );
            if (conflictingTimes.length > 0) {
                answerCallback(cb.id, "⛔ یک یا چند بازه انتخابی شما قبلاً رزرو شده است");
                editMessage(chatId, messageId,
                    `❌ این بازه‌ها دیگر در دسترس نیستند:\n${conflictingTimes.join("\n")}\n\nلطفاً دوباره انتخاب کنید.`,
                    { inline_keyboard: getTimesInline(user.day) }
                );
                user.times = user.times.filter(t => !conflictingTimes.includes(t));
                return;
            }

            if (!reservations[user.day]) reservations[user.day] = [];
            user.times.sort();
            for (const t of user.times) {
                await addReservation(user.day, t, user.name, user.phone, chatId);
                reservations[user.day].push({ name: user.name, phone: user.phone, time: t, chatId: chatId });
            }
            user.step = "main_menu";
            delete user.activeCount;
            await editMessage(chatId, messageId,
                `✅ رزرو ثبت شد\n\n👤 ${user.name}\n📅 ${user.day}\n⏰\n${user.times.join("\n")}\n\n📍 میدان ولیعصر، روبه‌روی دیوارنگاره\n\nبرای ارتباط با ادمین:\n@parchamdar_admin`,
                { inline_keyboard: [] }
            ); return;
        }

        if (data.startsWith("full_")) {
            answerCallback(cb.id, "⛔ این زمان پر شده است");
            return;
        }

        if ((reservations[user.day] || []).some(r => r.time === data)) {
            answerCallback(cb.id, "❌ این ساعت قبلاً رزرو شده است");
            return;
        }

        if (!user.times.includes(data)) {
            if (!isAdmin && user.times.length >= remainingSlots) {
                answerCallback(cb.id, `❌ شما در حال حاضر ${activeCount} رزرو فعال دارید و فقط می‌توانید ${remainingSlots} زمان جدید انتخاب کنید.`);
                return;
            }
            user.times.push(data);
        }

        let timeKeyboard = getTimesInline(user.day);
        editMessage(chatId, messageId, `انتخاب‌های شما (${user.times.length} از ${remainingSlots} مجاز):\n${user.times.join("\n")}`, { inline_keyboard: timeKeyboard });
    }
}

// ---------- توابع کمکی برای دکمه‌ها ----------
function buildDays() {
    const today = new Date();
    let days = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date();
        d.setDate(today.getDate() + i);
        const label = d.toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
        days.push([{ text: label, callback_data: "day_" + label }]);
    }
    days.push([{ text: "⬅️ بازگشت", callback_data: BACK }]);
    return days;
}

function sendInlineDays(chatId) {
    sendMessage(chatId, "روز را انتخاب کنید:", { reply_markup: JSON.stringify({ inline_keyboard: buildDays() }) });
}

function getTimesInline(day) {
    const times = [];
    const booked = reservations[day] || [];
    const now = new Date();
    const todayLabel = now.toLocaleDateString("fa-IR", { weekday: "long", day: "numeric", month: "long" });
    let startHour = 0, startMinute = 0;
    if (day === todayLabel) {
        const h = now.getHours();
        const m = now.getMinutes();
        if (m < 30) { startHour = h; startMinute = 30; }
        else { startHour = h + 1; startMinute = 0; }
    }
    for (let h = 0; h < 24; h++) {
        const next = (h + 1) % 24;
        const t1 = `${pad(h)}:00 - ${pad(h)}:30`;
        const t2 = `${pad(h)}:30 - ${pad(next)}:00`;
        if (day === todayLabel) {
            if (h < startHour) continue;
            if (h === startHour && startMinute === 30) {
                times.push([{ text: booked.some(r => r.time === t2) ? `❌ ${t2}` : t2, callback_data: booked.some(r => r.time === t2) ? "full_" + t2 : t2 }]);
                continue;
            }
        }
        times.push([
            { text: booked.some(r => r.time === t1) ? `❌ ${t1}` : t1, callback_data: booked.some(r => r.time === t1) ? "full_" + t1 : t1 },
            { text: booked.some(r => r.time === t2) ? `❌ ${t2}` : t2, callback_data: booked.some(r => r.time === t2) ? "full_" + t2 : t2 }
        ]);
    }
    times.push([{ text: "✅ تایید", callback_data: "confirm" }]);
    times.push([{ text: "⬅️ بازگشت", callback_data: BACK }]);
    return times;
}

function pad(n) { return n.toString().padStart(2, "0"); }

async function sendMessage(chatId, text, extra = {}) {
    await fetch(`${API}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, ...extra })
    });
}

async function editMessage(chatId, messageId, text, reply_markup) {
    await fetch(`${API}/editMessageText`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, reply_markup: JSON.stringify(reply_markup) })
    });
}

async function answerCallback(id, text) {
    await fetch(`${API}/answerCallbackQuery`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback_query_id: id, text, show_alert: false })
    });
}

async function sendDocument(chatId, filePath) {
    try {
        const formData = new FormData();
        formData.append("chat_id", chatId);
        const fileBuffer = fs.readFileSync(filePath);
        const fileBlob = new Blob([fileBuffer]);
        formData.append("document", fileBlob, "reservations.xlsx");
        await fetch(`${API}/sendDocument`, { method: "POST", body: formData });
    } catch (err) {
        console.error("Error sending document:", err);
        sendMessage(chatId, "❌ خطا در ارسال فایل اکسل");
    }
}

let reservations = {};

(async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS flagbearers (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL,
                phone TEXT NOT NULL,
                chat_id BIGINT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS bot_users (
                chat_id BIGINT PRIMARY KEY,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS reservations (
                id SERIAL PRIMARY KEY,
                day TEXT NOT NULL,
                time TEXT NOT NULL,
                name TEXT NOT NULL,
                phone TEXT NOT NULL,
                chat_id BIGINT NOT NULL,
                reminder_sent BOOLEAN DEFAULT FALSE,
                UNIQUE(day, time)
            )
        `);
        await pool.query(`ALTER TABLE reservations ADD COLUMN IF NOT EXISTS reminder_sent BOOLEAN DEFAULT FALSE`);
        reservations = await loadReservations();
        console.log("✅ Database connected and reservations loaded");

        // راه‌اندازی زمانبند یادآوری (هر ۱۰ دقیقه)
        if (process.env.REMINDERS_ENABLED !== 'false') {
            setInterval(checkAndSendReminders, 10 * 60 * 1000);
            setTimeout(checkAndSendReminders, 5000);
        }

        app.listen(PORT, () => {
            console.log(`🚀 BOT WEBHOOK SERVER RUNNING ON PORT ${PORT}...`);
        });
    } catch (err) {
        console.error("❌ Failed to connect to database:", err);
        process.exit(1);
    }
})();
