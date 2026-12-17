# Jadval boti (grammY)

Dars jadvali, imtihonlar, sessiya va eslatmalar. Rollar: admin va talaba.

## Ishga tushirish
1. @BotFather orqali bot yarating va tokenni oling.
2. `cp .env.example .env` va BOT_TOKEN hamda ADMIN_IDS ni to'ldiring.
3. `npm install`
4. `npm start`

## Eslatmalar
- Ertalab 07:00 dan keyin — bugungi darslar
- Dars boshlanishiga 30 daqiqa qolganda (LESSON_REMIND_MIN)
- Imtihonga 3 kun, 1 kun qolganda va imtihon kuni (09:00 da)
- Sessiya boshlanishiga 7 kun, 1 kun qolganda va birinchi kuni

Vaqt zonasi: Asia/Tashkent. Ma'lumotlar `data/db.json` da saqlanadi.
Admin buyruqlari: /admin
