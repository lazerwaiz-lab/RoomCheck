require('dotenv').config();

process.env.TZ = 'Africa/Porto-Novo';

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer'); // ✉️ Ajouté pour l'envoi d'e-mails

const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const serviceAccount = require('./serviceAccountKey.json');

// Initialisation de Firebase Admin
if (getApps().length === 0) {
    initializeApp({
        credential: cert(serviceAccount)
    });
}

const db = getFirestore();

const TOKEN_ENC_KEY_HEX = (process.env.TOKEN_ENC_KEY || '').trim();
const TOKEN_ENC_KEY = /^[0-9a-fA-F]{64}$/.test(TOKEN_ENC_KEY_HEX)
    ? Buffer.from(TOKEN_ENC_KEY_HEX, 'hex')
    : null;

function encryptDgiToken(plainToken) {
    if (!plainToken) return null;
    if (!TOKEN_ENC_KEY) {
        throw new Error("Clé serveur TOKEN_ENC_KEY manquante ou invalide (64 hex requis).");
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', TOKEN_ENC_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(String(plainToken), 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptDgiToken(payloadOrPlain) {
    if (!payloadOrPlain) return '';
    const str = String(payloadOrPlain);
    const parts = str.split(':');
    if (parts.length !== 3) return str;
    if (!TOKEN_ENC_KEY) {
        throw new Error("Clé serveur TOKEN_ENC_KEY manquante pour déchiffrer le token DGI.");
    }
    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const ciphertext = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', TOKEN_ENC_KEY, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}


const app = express();

// ✉️ Configuration du transporteur SMTP pour noreply@centillion.online
const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp-relay.brevo.com',
    port: Number(process.env.SMTP_PORT) || 587,
    secure: false,
    auth: {
        user: process.env.SMTP_USER || 'baa4d9001@smtp-brevo.com',
        pass: process.env.BREVO_SMTP_PASS
    },
    tls: {
        rejectUnauthorized: false
    },
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 20000
});

app.use(
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: [
        "'self'", 
        "'unsafe-inline'", 
        "https://cdn.jsdelivr.net", 
        "https://cdnjs.cloudflare.com", 
        "https://www.gstatic.com"
      ],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: [
        "'self'", 
        "https://rc.centillion.online", 
        "https://roomcheck.centillion.online", 
        "http://localhost:3000", 
        "http://127.0.0.1:3000",
        "http://localhost:3001",
        "http://127.0.0.1:3001",
        "https://firestore.googleapis.com",
        "https://*.firestore.googleapis.com",
        "https://*.googleapis.com"
      ]
    },
  })
);

const loginLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 10,
    message: {
        success: false,
        message: "Trop de tentatives de connexion échouées. Veuillez réessayer dans 5 minutes."
    },
    standardHeaders: true,
    legacyHeaders: false,
});

// ==========================================
// 🌟 2. SYSTÈMES DE MIROIR LOCAL (RC-LOCALDATA)
// ==========================================
const LOCAL_DATA_ROOT = path.join(__dirname, 'RC-LOCALDATA');

function saveToLocalMirror(hotelId, collectionName, docId, data) {
    if (!hotelId || !collectionName) return;
    try {
        const dirPath = path.join(LOCAL_DATA_ROOT, 'hotels', String(hotelId), String(collectionName));
        if (!fs.existsSync(dirPath)) {
            fs.mkdirSync(dirPath, { recursive: true });
        }
        const fileName = docId ? `${docId}.json` : `_collection.json`;
        const filePath = path.join(dirPath, fileName);

        let fileData = {};
        if (fs.existsSync(filePath)) {
            try { fileData = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (e) { fileData = {}; }
        }
        if (docId) {
            fileData = { ...fileData, ...data, id: docId, localUpdatedAt: new Date().toISOString() };
        } else {
            fileData = data;
        }
        fs.writeFileSync(filePath, JSON.stringify(fileData, null, 2), 'utf8');
    } catch (e) {
        console.error("[SYS-42] SKEW_WR_0x5D // ERR_423_MUX", e.message);
    }
}

function readFromLocalMirror(hotelId, collectionName, docId) {
    try {
        const filePath = path.join(LOCAL_DATA_ROOT, 'hotels', String(hotelId), String(collectionName), docId ? `${docId}.json` : `_collection.json`);
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'));
        }
    } catch (e) {
        console.error("[SYS-43] SKEW_RD_0x7B // ERR_423_MUX", e);
    }
    return null;
}

// 1. Configuration CORS
const allowedOrigins = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
    'https://roomcheck.centillion.online',
    'https://rc.centillion.online'
];

app.use(cors({
    origin: function (origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Accès bloqué par la politique CORS'));
        }
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-user-id'],
    credentials: true
}));

app.use(express.json({ limit: '2mb' }));
app.use(express.static(__dirname));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// ==========================================
// 💎 DÉFINITION DES PLANS ET LIMITES DE CHAMBRES
// ==========================================
const SUBSCRIPTION_PLANS = {
    'essentielle': { min: 30, max: 50, name: 'Formule Essentielle' },
    'pro': { min: 50, max: 80, name: 'Formule Pro & F&B' },
    'avancee': { min: 80, max: 100, name: 'Formule Avancée / Luxe' },
    'enterprise': { min: 101, max: 9999, name: 'Formule Enterprise' }
};

// ==========================================
// 🎨 EN-TÊTE HTML CONFORME : LOGO À GAUCHE + RoomCheck - OBJET (EN GRAS)
// ==========================================
const getStandardEmailHeader = (title = '') => `
    <div style="background-color: #0f172a; padding: 20px; text-align: center;">
        <table align="center" cellpadding="0" cellspacing="0" style="margin: 0 auto;">
            <tr>
                <td style="vertical-align: middle; text-align: center;">
                    <div style="background-color: #ffffff; width: 40px; height: 40px; border-radius: 8px; display: inline-block; vertical-align: middle; text-align: center;">
                        <table width="100%" height="40" cellpadding="0" cellspacing="0">
                            <tr>
                                <td align="center" valign="middle" style="height: 40px;">
                                    <img src="https://roomcheck.centillion.online/IT_RoomCheck.png" alt="Logo" style="width: 28px; height: 28px; display: block; margin: 0 auto;" />
                                </td>
                            </tr>
                        </table>
                    </div>
                </td>
                <td style="vertical-align: middle; padding-left: 12px; text-align: left;">
                    <span style="color: #ffffff; font-size: 20px; font-weight: bold; font-family: Arial, sans-serif; display: inline-block; vertical-align: middle;">
                        Room<span style="color: #48bdb2;">Check</span>${title ? ` - <strong style="color: #ffffff;">${title}</strong>` : ''}
                    </span>
                </td>
            </tr>
        </table>
    </div>
`;

// ==========================================
// 0. ROUTE DE GÉNÉRATION DU TOKEN SÉCURISÉ
// ==========================================
app.post('/api/generate-subscription-token', async (req, res) => {
    const { plan } = req.body;
    
    if (!plan || !SUBSCRIPTION_PLANS[plan.toLowerCase()]) {
        return res.status(400).json({ success: false, message: "Plan invalide." });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + (15 * 60 * 1000);

    try {
        await db.collection('subscription_tokens').doc(token).set({
            plan: plan.toLowerCase(),
            expiresAt: expiresAt,
            used: false,
            createdAt: new Date().toISOString()
        });

        return res.json({ success: true, token: token });
    } catch (error) {
        console.error("Erreur génération token:", error);
        return res.status(500).json({ success: false, message: "Erreur serveur." });
    }
});

function randomFrom(chars, count = 1) {
    const bytes = crypto.randomBytes(count);
    let out = '';
    for (let i = 0; i < count; i++) {
        out += chars[bytes[i] % chars.length];
    }
    return out;
}

function generateRoomCheckHotelId(hotelName = '') {
    const cleanHotelName = String(hotelName)
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();

    const firstWordRaw = cleanHotelName.split(/\s+/)[0] || 'HOTEL';
    const firstWord = (firstWordRaw.replace(/[^a-zA-Z0-9]/g, '') || 'HOTEL').toUpperCase();

    const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const LOWER = 'abcdefghijklmnopqrstuvwxyz';
    const LETTERS = UPPER + LOWER;
    const DIGITS = '0123456789';

    const p1Upper = randomFrom(UPPER, 1);
    const p2Lower = randomFrom(LOWER, 1);
    const p3Digits5 = randomFrom(DIGITS, 5);
    const p4Lower2 = randomFrom(LOWER, 2);
    const p5Digits4 = randomFrom(DIGITS, 4);
    const p6Lower2 = randomFrom(LOWER, 2);
    const p7Digits3 = randomFrom(DIGITS, 3);
    const p8LetterEnd = randomFrom(LETTERS, 1);

    return `${firstWord}-RCK-${p1Upper}${p2Lower}${p3Digits5}${p4Lower2}${p5Digits4}${p6Lower2}${p7Digits3}${p8LetterEnd}`;
}

// ==========================================
// 1. ROUTE D'INSCRIPTION D'UN NOUVEL HÔTEL
// ==========================================
app.post('/api/register-hotel', async (req, res) => {
    const { hotelName, adminName, adminEmail, password, otaSync, token } = req.body;

    if (!hotelName || !adminName || !adminEmail || !password || !token) {
        return res.status(400).json({ success: false, message: 'Tous les champs sont obligatoires, y compris le jeton d\'abonnement.' });
    }

    try {
        const cleanName = hotelName.trim();
        const cleanEmail = adminEmail.trim().toLowerCase();

        const tokenDocRef = db.collection('subscription_tokens').doc(token);
        const tokenDoc = await tokenDocRef.get();

        if (!tokenDoc.exists) {
            return res.status(400).json({ success: false, message: "Jeton d'abonnement invalide ou introuvable." });
        }

        const tokenData = tokenDoc.data();

        if (tokenData.used || Date.now() > tokenData.expiresAt) {
            return res.status(400).json({ success: false, message: "Ce lien d'inscription a expiré ou a déjà été utilisé." });
        }

        const planKey = tokenData.plan;
        const planConfig = SUBSCRIPTION_PLANS[planKey];

        if (!planConfig) {
            return res.status(400).json({ success: false, message: "Formule d'abonnement associée invalide." });
        }

        const allHotelsSnapshot = await db.collection('hotels').get();
        let existingHotelName = null;

        for (const doc of allHotelsSnapshot.docs) {
            const data = doc.data();
            if (data.name && data.name.trim().toLowerCase() === cleanName.toLowerCase()) {
                existingHotelName = data.name;
                break;
            }
        }

        if (existingHotelName) {
            return res.status(409).json({
                success: false,
                message: `L'établissement "${existingHotelName}" est déjà enregistré.`
            });
        }

        for (const hotelDoc of allHotelsSnapshot.docs) {
            const configUserDoc = await hotelDoc.ref.collection('config').doc('users').get();
            if (configUserDoc.exists) {
                const configData = configUserDoc.data();
                if (Array.isArray(configData.users)) {
                    const exists = configData.users.some(u => (u.email || '').toLowerCase() === cleanEmail);
                    if (exists) {
                        return res.status(409).json({
                            success: false,
                            message: "Compte existant : connectez-vous ou utilisez un autre identifiant."
                        });
                    }
                }
            }
        }

        const hotelOtaConfig = {
            enabled: otaSync && otaSync.enabled ? true : false,
            bookingIcalUrl: otaSync && otaSync.bookingIcalUrl ? otaSync.bookingIcalUrl.trim() : '',
            expediaIcalUrl: otaSync && otaSync.expediaIcalUrl ? otaSync.expediaIcalUrl.trim() : '',
            lastSync: null
        };

        await tokenDocRef.update({ used: true });

        const customHotelId = generateRoomCheckHotelId(cleanName);
        const hotelRef = db.collection('hotels').doc(customHotelId);

        await hotelRef.set({
            name: cleanName,
            subscriptionPlan: planKey,
            roomLimits: {
                min: planConfig.min,
                max: planConfig.max
            },
            otaSync: hotelOtaConfig,
            createdAt: new Date().toISOString()
        });

        const hotelId = customHotelId;

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password.trim(), salt);
        const adminId = 'usr_' + Date.now() + '_creator';

        const creatorAdminUser = {
            id: adminId,
            fullName: adminName.trim(),
            username: cleanEmail,
            password: hashedPassword,
            passwordHash: hashedPassword,
            department: 'ADMIN',
            role: 'superadmin',
            isCreator: true,
            colorMark: 'red',
            createdBy: 'SYSTEM_REGISTER',
            createdAt: new Date().toISOString()
        };

        await db.collection('hotels').doc(hotelId).collection('config').doc('users').set({
            hotelId: hotelId,
            users: [creatorAdminUser],
            updatedAt: new Date().toISOString()
        });

        saveToLocalMirror(hotelId, 'config', 'users', { hotelId, users: [creatorAdminUser] });
        saveToLocalMirror(hotelId, '_meta', 'info', {
            name: cleanName,
            hotelId,
            subscriptionPlan: planKey,
            roomLimits: planConfig,
            otaSync: hotelOtaConfig
        });

        // ✉️ ENVOI DE L'E-MAIL DE BIENVENUE LORS DE L'INSCRIPTION DE L'HÔTEL
        try {
            const frontendBaseUrl = (req.headers.origin || req.headers.referer || '').includes('centillion.online')
                ? 'https://roomcheck.centillion.online'
                : 'http://localhost:3000';

            const loginUrl = `${frontendBaseUrl}/login.html`;

            const htmlWelcomeContent = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                    ${getStandardEmailHeader('Bienvenue')}
                    <div style="padding: 30px 25px;">
                        <p style="color: #334155; font-size: 15px; line-height: 1.5; margin-top: 0;">Bonjour <strong>${adminName}</strong>,</p>
                        <p style="color: #334155; font-size: 15px; line-height: 1.5;">Félicitations ! Votre établissement <strong>${cleanName}</strong> a été créé avec succès.</p>
                        <p style="color: #334155; font-size: 15px; line-height: 1.5;">Merci d'avoir choisi <strong>RoomCheck</strong> pour la gestion de votre hôtel.</p>
                        <p style="color: #334155; font-size: 15px; line-height: 1.5;">Vous pouvez dès à présent vous connecter à votre console d'administration à l'aide de votre identifiant (<strong>${cleanEmail}</strong>) :</p>
                        
                        <div style="text-align: center; margin: 35px 0;">
                            <a href="${loginUrl}" style="background-color: #48bdb2; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block; box-shadow: 0 4px 6px rgba(72, 189, 178, 0.3);">Accéder à mon espace RoomCheck</a>
                        </div>
                        
                        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 25px 0;">
                        <p style="font-size: 12px; color: #94a3b8; text-align: center; font-weight: bold; letter-spacing: 0.5px; margin: 0;">RoomCheck - Centillion.Online</p>
                    </div>
                </div>
            `;

            await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'accept': 'application/json',
                    'api-key': process.env.BREVO_SMTP_PASS,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sender: { name: "RoomCheck Support", email: "noreply@centillion.online" },
                    to: [{ email: cleanEmail }],
                    subject: `Bienvenue sur RoomCheck - Gestion de l'hôtel ${cleanName}`,
                    htmlContent: htmlWelcomeContent,
                    textContent: `Bonjour ${adminName},\n\nFélicitations ! Votre établissement ${cleanName} a été créé avec succès. Merci d'avoir choisi RoomCheck pour la gestion de votre hôtel.\n\nConnectez-vous ici : ${loginUrl}\n\nRoomCheck - Centillion.Online`
                })
            });
        } catch (emailErr) {
            console.error("[AUTH-99] SKEW_MAIL_0x62 // ERR_423_MUX", emailErr);
        }

        return res.json({
            success: true,
            message: 'Établissement et administrateur créés avec succès !',
            hotelId: hotelId,
            hotelName: cleanName,
            plan: planConfig.name
        });

    } catch (error) {
        console.error("[HTL-41] SKEW_REG_0x8D // ERR_423_MUX", error);
        return res.status(500).json({ success: false, message: 'Erreur serveur.' });
    }
});

// ==========================================
// 2. ROUTE UNIQUE DE LOGIN (SANS ENVOI PRÉMATURÉ D'E-MAIL)
// ==========================================
app.post('/api/login', async (req, res) => {
    const { username, email, password } = req.body;
    const identifier = (username || email || '').trim().toLowerCase();

    if (!identifier || !password) {
        return res.status(400).json({ success: false, message: 'Veuillez renseigner votre identifiant/email et votre mot de passe.' });
    }

    try {
        const hotelsSnapshot = await db.collection('hotels').get();
        let foundUser = null;
        let foundHotel = null;
        let userDocRef = null;

        for (const hotelDoc of hotelsSnapshot.docs) {
            const hotelId = hotelDoc.id;
            const hotelData = hotelDoc.data();
            
            const configUserDocRef = hotelDoc.ref.collection('config').doc('users');
            const configUserDoc = await configUserDocRef.get();
            
            if (configUserDoc.exists) {
                const configData = configUserDoc.data();
                
                saveToLocalMirror(hotelId, 'config', 'users', configData);
                saveToLocalMirror(hotelId, '_meta', 'info', hotelData);

                if (Array.isArray(configData.users)) {
                    const targetInConfig = configData.users.find(u => 
                        (u.username || '').trim().toLowerCase() === identifier ||
                        (u.email || '').trim().toLowerCase() === identifier
                    );

                    if (targetInConfig) {
                        foundUser = {
                            id: targetInConfig.id || targetInConfig.uid || targetInConfig.userId || ('usr_' + Date.now()),
                            ...targetInConfig
                        };
                        foundHotel = { id: hotelId, ...hotelData };
                        userDocRef = configUserDocRef;
                        break;
                    }
                }
            }
        }

        if (!foundUser) {
            const hotelsDir = path.join(LOCAL_DATA_ROOT, 'hotels');
            if (fs.existsSync(hotelsDir)) {
                const hotelDirs = fs.readdirSync(hotelsDir);
                for (const hId of hotelDirs) {
                    const localConfigUsers = readFromLocalMirror(hId, 'config', 'users');
                    const localInfo = readFromLocalMirror(hId, '_meta', 'info');

                    if (localConfigUsers && Array.isArray(localConfigUsers.users)) {
                        const targetInLocal = localConfigUsers.users.find(u => 
                            (u.username || '').trim().toLowerCase() === identifier ||
                            (u.email || '').trim().toLowerCase() === identifier
                        );

                        if (targetInLocal) {
                            foundUser = {
                                id: targetInLocal.id || ('usr_' + Date.now()),
                                ...targetInLocal
                            };
                            foundHotel = { id: hId, name: localInfo ? localInfo.name : 'Hôtel Local' };
                            break;
                        }
                    }
                }
            }
        }

        if (!foundUser) {
            return res.status(401).json({ success: false, message: 'Identifiant ou mot de passe incorrect.' });
        }

        const now = Date.now();
        const loginAttempts = foundUser.loginAttempts || { count: 0, lockoutUntil: null, finalLockout: false };

        if (loginAttempts.finalLockout) {
            return res.status(403).json({
                success: false,
                message: "Compte bloqué suite à des échecs répétés. Veuillez demander une réinitialisation de votre mot de passe à votre administrateur."
            });
        }

        if (loginAttempts.lockoutUntil && now < loginAttempts.lockoutUntil) {
            const remainingMinutes = Math.ceil((loginAttempts.lockoutUntil - now) / (60 * 1000));
            return res.status(429).json({
                success: false,
                message: `Trop de tentatives infructueuses. Compte temporairement verrouillé. Réessayez dans ${remainingMinutes} minute(s).`
            });
        } else if (loginAttempts.lockoutUntil && now >= loginAttempts.lockoutUntil) {
            loginAttempts.count = 5;
            loginAttempts.lockoutUntil = null;
        }

        const storedPassword = foundUser.passwordHash || foundUser.password || '';
        let isPasswordCorrect = false;

        if (storedPassword.startsWith('$2')) {
            isPasswordCorrect = await bcrypt.compare(password.trim(), storedPassword);
        } else {
            isPasswordCorrect = (password.trim() === storedPassword);
        }

        if (!isPasswordCorrect) {
            loginAttempts.count += 1;

            if (loginAttempts.count === 5) {
                loginAttempts.lockoutUntil = now + (5 * 60 * 1000);
                await updateLoginAttemptsInDb(userDocRef, foundUser.id, loginAttempts, foundHotel.id);
                return res.status(429).json({
                    success: false,
                    message: "Mot de passe incorrect. 5 tentatives atteintes : votre compte est verrouillé pendant 5 minutes."
                });
            }

            if (loginAttempts.count >= 8) {
                loginAttempts.finalLockout = true;
                await updateLoginAttemptsInDb(userDocRef, foundUser.id, loginAttempts, foundHotel.id);
                return res.status(403).json({
                    success: false,
                    message: "Trop d'échecs consécutifs après la période de pause. Votre compte est bloqué : veuillez demander une réinitialisation de votre mot de passe à votre administrateur."
                });
            }

            await updateLoginAttemptsInDb(userDocRef, foundUser.id, loginAttempts, foundHotel.id);
            const attemptsLeft = loginAttempts.count < 5 ? (5 - loginAttempts.count) : (8 - loginAttempts.count);
            return res.status(401).json({
                success: false,
                message: `Identifiant ou mot de passe incorrect. Il vous reste ${attemptsLeft} tentative(s) avant verrouillage.`
            });
        }

        loginAttempts.count = 0;
        loginAttempts.lockoutUntil = null;
        loginAttempts.finalLockout = false;
        await updateLoginAttemptsInDb(userDocRef, foundUser.id, loginAttempts, foundHotel.id);

        const sessionToken = crypto.randomBytes(32).toString('hex');
        foundUser.sessionToken = sessionToken;

        const userDocSnap = await userDocRef.get();
        if (userDocSnap.exists) {
            const data = userDocSnap.data();
            let usersArray = data.users || [];

            usersArray = usersArray.map(u => {
                if (u.id === foundUser.id) {
                    return { ...u, sessionToken: sessionToken };
                }
                return u;
            });

            await userDocRef.update({ users: usersArray });
        }

        delete foundUser.passwordHash;
        delete foundUser.password;
        delete foundUser.loginAttempts;

        return res.json({
            success: true,
            token: sessionToken,
            mustChangePassword: foundUser.isFirstLogin === true,
            user: foundUser,
            hotel: {
                id: foundHotel.id,
                name: foundHotel.name || 'Hôtel'
            }
        });

    } catch (error) {
        console.error('Erreur Critique Login:', error);
        return res.status(500).json({ success: false, message: 'Erreur interne du serveur lors de la connexion.' });
    }
});

// ==========================================
// ✉️ ROUTE DE TRACAGE DU CLIC SUR L'INTERFACE (ENVOI DE L'E-ALERTE)
// ==========================================
app.post('/api/log-interface-access', async (req, res) => {
    const { token, interfaceName } = req.body;

    if (!token || !interfaceName) {
        return res.status(400).json({ success: false, message: "Token ou nom d'interface manquant." });
    }

    try {
        const hotelsSnapshot = await db.collection('hotels').get();
        let matchedUser = null;

        for (const hotelDoc of hotelsSnapshot.docs) {
            const userDoc = await db.collection('hotels').doc(hotelDoc.id).collection('config').doc('users').get();

            if (userDoc.exists) {
                const data = userDoc.data();
                const usersArray = data.users || [];
                const found = usersArray.find(u => u.sessionToken === token);
                if (found) {
                    matchedUser = found;
                    break;
                }
            }
        }

        if (!matchedUser) {
            return res.status(401).json({ success: false, message: "Session invalide." });
        }

        const userRoleStr = (matchedUser.role || '').toLowerCase();
        
        if (userRoleStr && userRoleStr !== 'user' && !userRoleStr.includes('housekeeping')) {
            const userEmail = matchedUser.email || matchedUser.username;
            const userName = matchedUser.fullName || matchedUser.username || 'Collaborateur';
            const loginTime = new Date().toLocaleString('fr-FR', { timeZone: 'Africa/Porto-Novo' });

            const frontendBaseUrl = (req.headers.origin || req.headers.referer || '').includes('centillion.online') 
                ? 'https://roomcheck.centillion.online' 
                : 'http://localhost:3000';

            const resetSecurityLink = `${frontendBaseUrl}/login.html`;

            const htmlAlertContent = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                    ${getStandardEmailHeader('Alerte Sécurité')}
                    <div style="padding: 30px 25px;">
                        <p style="color: #334155; font-size: 15px; line-height: 1.5; margin-top: 0;">Bonjour <strong>${userName}</strong>,</p>
                        <p style="color: #334155; font-size: 15px; line-height: 1.5;">Vous venez d'accéder avec succès à l'une de vos interfaces RoomCheck.</p>
                        
                        <div style="background: #f8fafc; border-left: 4px solid #48bdb2; padding: 12px 16px; margin: 20px 0; font-size: 13px; color: #334155;">
                            <strong>Interface sélectionnée :</strong> ${interfaceName}<br>
                            <strong>Date / Heure :</strong> ${loginTime}
                        </div>

                        <p style="color: #64748b; font-size: 13px; line-height: 1.5;">Si vous êtes à l'origine de cette action, vous pouvez ignorer cet e-mail en toute sécurité.</p>
                        
                        <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 20px; margin: 25px auto 0 auto; max-width: 450px; text-align: center;">
                            <p style="color: #dc2626; font-size: 13px; font-weight: bold; margin: 0 0 8px 0;">Ce n'est pas vous ?</p>
                            <p style="color: #7f1d1d; font-size: 12px; margin: 0 0 15px 0; line-height: 1.4;">Si vous n'avez pas initié cette connexion, sécurisez votre compte immédiatement.</p>
                            <a href="${resetSecurityLink}" style="background-color: #dc2626; color: white; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 12px; display: inline-block;">Sécuriser mon compte</a>
                        </div>

                        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 25px 0;">
                        <p style="font-size: 12px; color: #94a3b8; text-align: center; font-weight: bold; margin: 0;">RoomCheck - Centillion.Online</p>
                    </div>
                </div>
            `;

            await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'accept': 'application/json',
                    'api-key': process.env.BREVO_SMTP_PASS,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sender: { name: "RoomCheck Security", email: "noreply@centillion.online" },
                    to: [{ email: userEmail }],
                    subject: `Alerte de connexion - ${interfaceName}`,
                    htmlContent: htmlAlertContent,
                    textContent: `Bonjour ${userName},\n\nVous venez d'accéder à l'interface : ${interfaceName} (${loginTime}).\n\nSi ce n'est pas vous, sécurisez votre compte ici : ${resetSecurityLink}`
                })
            });
        }

        return res.json({ success: true, message: "Accès enregistré et e-mail d'alerte envoyé." });
    } catch (error) {
        console.error("[HTL-43] SKEW_REG_0xA6 // ERR_423_MUX", error);
        return res.status(500).json({ success: false, message: "Erreur serveur." });
    }
});

async function updateLoginAttemptsInDb(userDocRef, userId, loginAttemptsData, hotelId) {
    if (!userDocRef) return;
    try {
        const docSnap = await userDocRef.get();
        if (docSnap.exists) {
            const data = docSnap.data();
            if (Array.isArray(data.users)) {
                data.users = data.users.map(u => {
                    if ((u.id || u.uid || u.userId) === userId || u.email === userId || u.username === userId) {
                        return { ...u, loginAttempts: loginAttemptsData };
                    }
                    return u;
                });
                data.updatedAt = new Date().toISOString();
                await userDocRef.set(data);
                saveToLocalMirror(hotelId, 'config', 'users', data);
            }
        }
    } catch (e) {
        console.error("[AUTH-100] SKEW_UPD_0xC1 // ERR_423_MUX", e);
    }
}

app.post('/api/admin/login', (req, res) => {
    req.url = '/api/login';
    return app._router.handle(req, res);
});

// ==========================================
// 3. GESTION DES UTILISATEURS DANS CONFIG/USERS
// ==========================================

app.get('/api/admin/users', async (req, res) => {
    const { hotelId } = req.query;

    if (!hotelId) {
        return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });
    }

    try {
        const docSnap = await db.collection('hotels').doc(hotelId).collection('config').doc('users').get();
        if (!docSnap.exists) {
            return res.json({ success: true, users: [] });
        }

        const configData = docSnap.data();
        saveToLocalMirror(hotelId, 'config', 'users', configData);

        const usersList = (configData.users || []).map(u => {
            const copy = { ...u };
            delete copy.password;
            delete copy.passwordHash;
            return copy;
        });

        return res.json({ success: true, users: usersList });
    } catch (error) {
        const localData = readFromLocalMirror(hotelId, 'config', 'users');
        if (localData && Array.isArray(localData.users)) {
            const usersList = localData.users.map(u => {
                const copy = { ...u };
                delete copy.password;
                delete copy.passwordHash;
                return copy;
            });
            return res.json({ success: true, users: usersList, source: 'RC-LOCALDATA-OFFLINE' });
        }

        return res.status(500).json({ success: false, message: 'Erreur serveur et données locales introuvables.' });
    }
});

app.post('/api/admin/users', async (req, res) => {
    try {
        const { hotelId, fullName, username, password, department, role, createdBy, isCreator, email } = req.body;

        if (!hotelId || !username || !password) {
            return res.status(400).json({ success: false, message: 'Données manquantes.' });
        }

        const configDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await configDocRef.get();

        let currentUsers = [];
        if (docSnap.exists) {
            currentUsers = docSnap.data().users || [];
        }

        const cleanUsername = username.trim().toLowerCase();
        const cleanEmail = email ? email.trim().toLowerCase() : cleanUsername;

        if (currentUsers.some(u => (u.username || '').toLowerCase() === cleanUsername || (u.email && u.email.toLowerCase() === cleanEmail))) {
            return res.status(409).json({ success: false, message: 'Un utilisateur avec cet identifiant ou cet e-mail existe déjà.' });
        }

        const rawPassword = password.trim();
        let hashedPassword;
        if (!rawPassword.startsWith('$2a$') && !rawPassword.startsWith('$2b$') && !rawPassword.startsWith('$2y$')) {
            hashedPassword = await bcrypt.hash(rawPassword, 10);
        } else {
            hashedPassword = rawPassword;
        }

        const userId = 'usr_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
        const isCreatorVal = !!isCreator;

        const newUser = {
            id: userId,
            fullName: fullName ? fullName.trim() : 'Utilisateur',
            username: cleanUsername,
            email: cleanEmail,
            password: hashedPassword,
            passwordHash: hashedPassword,
            department: department || 'IT',
            role: role || 'user',
            isCreator: isCreatorVal,
            isFirstLogin: true,
            colorMark: isCreatorVal ? 'red' : 'default',
            createdBy: createdBy || 'Superadmin',
            createdAt: new Date().toISOString()
        };

        currentUsers.push(newUser);

        const payloadToSave = {
            hotelId: hotelId,
            users: currentUsers,
            updatedAt: new Date().toISOString()
        };

        await configDocRef.set(payloadToSave, { merge: true });
        saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

        // ✉️ ENVOI DE L'E-MAIL DE BIENVENUE AU NOUVEAU COLLABORATEUR CRÉÉ
        try {
            const frontendBaseUrl = (req.headers.origin || req.headers.referer || '').includes('centillion.online') 
                ? 'https://roomcheck.centillion.online' 
                : 'http://localhost:3000';

            await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'accept': 'application/json',
                    'api-key': process.env.BREVO_SMTP_PASS,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sender: { name: "RoomCheck Administration", email: "noreply@centillion.online" },
                    to: [{ email: cleanEmail }],
                    subject: "Bienvenue sur RoomCheck - Votre compte collaborateur",
                    htmlContent: `
                        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; overflow: hidden;">
                            ${getStandardEmailHeader('Compte Collaborateur')}
                            <div style="padding: 25px;">
                                <p style="color: #334155;">Bonjour <strong>${newUser.fullName}</strong>,</p>
                                <p style="color: #334155;">Un compte collaborateur vient d'être créé pour vous. Vous pouvez dès à présent vous connecter en utilisant votre identifiant : <strong>${cleanEmail}</strong></p>
                                <div style="text-align: center; margin: 30px 0;">
                                    <a href="${frontendBaseUrl}/login.html" style="background-color: #48bdb2; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; display: inline-block;">Accéder à RoomCheck</a>
                                </div>
                            </div>
                        </div>
                    `,
                    textContent: `Bonjour ${newUser.fullName},\n\nUn compte collaborateur vient d'être créé pour vous sur RoomCheck. Connectez-vous avec votre identifiant : ${cleanEmail}\n\nLien : ${frontendBaseUrl}/login.html`
                })
            });
        } catch (collabEmailErr) {
            console.error("[AUTH-101] SKEW_MAIL_0xD8 // ERR_423_MUX", collabEmailErr);
        }

        const safeUser = { ...newUser };
        delete safeUser.password;
        delete safeUser.passwordHash;

        return res.status(201).json({ success: true, message: 'Utilisateur créé avec succès !', user: safeUser });
    } catch (error) {
        console.error("[AUTH-102] SKEW_CRT_0xE3 // ERR_423_MUX", error);
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.put('/api/admin/users/:id', async (req, res) => {
    const userId = req.params.id;
    const { hotelId, fullName, username, department, role } = req.body;

    if (!hotelId) {
        return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });
    }

    try {
        const configDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await configDocRef.get();

        if (!docSnap.exists) {
            return res.status(404).json({ success: false, message: 'Dossier utilisateurs introuvable.' });
        }

        let users = docSnap.data().users || [];
        const index = users.findIndex(u => u.id === userId);

        if (index === -1) {
            return res.status(404).json({ success: false, message: 'Utilisateur non trouvé dans config/users.' });
        }

        users[index] = {
            ...users[index],
            fullName: fullName ? fullName.trim() : users[index].fullName,
            username: username ? username.trim().toLowerCase() : users[index].username,
            department: department || users[index].department,
            role: role || users[index].role,
            updatedAt: new Date().toISOString()
        };

        const payloadToSave = { hotelId, users, updatedAt: new Date().toISOString() };
        await configDocRef.update(payloadToSave);
        saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

        return res.json({ success: true, message: 'Utilisateur mis à jour avec succès !' });
    } catch (error) {
        const localData = readFromLocalMirror(hotelId, 'config', 'users');
        if (localData && Array.isArray(localData.users)) {
            const index = localData.users.findIndex(u => u.id === userId);
            if (index !== -1) {
                localData.users[index] = {
                    ...localData.users[index],
                    fullName: fullName ? fullName.trim() : localData.users[index].fullName,
                    username: username ? username.trim().toLowerCase() : localData.users[index].username,
                    department: department || localData.users[index].department,
                    role: role || localData.users[index].role,
                    updatedAt: new Date().toISOString()
                };
                saveToLocalMirror(hotelId, 'config', 'users', localData);
                return res.json({ success: true, message: 'Utilisateur mis à jour (Mode Hors-ligne RC-LOCALDATA)' });
            }
        }

        return res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/admin/users/reset-password', async (req, res) => {
    let { hotelId, targetUserId, newPassword, requesterId, token } = req.body;

    if (token && hotelId) {
        try {
            const reqDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordResets');
            const reqDocSnap = await reqDocRef.get();
            let resets = reqDocSnap.exists ? (reqDocSnap.data().resets || []) : [];
            
            const activeReset = resets.find(r => r.token === token && r.expiresAt > Date.now());
            if (!activeReset) {
                return res.json({ success: false, message: 'Lien de réinitialisation invalide ou expiré.' });
            }

            targetUserId = activeReset.userId;
            requesterId = activeReset.userId;
        } catch (err) {
            console.error("Erreur validation token:", err);
            return res.json({ success: false, message: 'Erreur lors de la validation du token.' });
        }
    }

    if (!hotelId || !targetUserId || !newPassword || newPassword.trim() === '' || !requesterId) {
        return res.json({ success: false, message: 'Paramètres manquants pour la réinitialisation.' });
    }

    try {
        const configDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await configDocRef.get();

        if (!docSnap.exists) {
            return res.json({ success: false, message: 'Dossier utilisateurs introuvable.' });
        }

        let users = docSnap.data().users || [];

        if (!token) {
            const requester = users.find(u => u.id === requesterId || u.uid === requesterId || u.username === requesterId || u.email === requesterId);
            const rawRole = requester ? (requester.role || requester.roles || '') : '';
            const rolesArray = typeof rawRole === 'string' ? rawRole.split(',').map(r => r.trim().toLowerCase()) : Array.isArray(rawRole) ? rawRole.map(r => String(r).trim().toLowerCase()) : [];
            const isRequesterSuperAdmin = rolesArray.includes('superadmin') || rolesArray.includes('admin') || rolesArray.includes('it');

            if (!requester || !isRequesterSuperAdmin) {
                return res.json({ success: false, message: "Vous n'êtes pas autorisé à modifier les mots de passe." });
            }
        }

        const index = users.findIndex(u => u.id === targetUserId);
        if (index === -1) {
            return res.json({ success: false, message: 'Utilisateur introuvable.' });
        }

        const hashedPassword = await bcrypt.hash(newPassword.trim(), 10);
        const nowIso = new Date().toISOString();

        users[index].password = hashedPassword;
        users[index].passwordHash = hashedPassword;
        users[index].isFirstLogin = true; 
        users[index].updatedAt = nowIso;
        users[index].passwordUpdatedAt = nowIso;
        
        users[index].loginAttempts = {
            count: 0,
            finalLockout: false,
            lockoutUntil: null
        };

        const payloadToSave = { hotelId, users, updatedAt: nowIso };
        await configDocRef.update(payloadToSave);
        saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

        if (token) {
            const reqDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordResets');
            const reqDocSnap = await reqDocRef.get();
            if (reqDocSnap.exists) {
                let resets = reqDocSnap.data().resets || [];
                resets = resets.filter(r => r.token !== token);
                await reqDocRef.set({ resets, updatedAt: nowIso });
                saveToLocalMirror(hotelId, 'config', 'passwordResets', { resets });
            }
        }

        return res.json({ success: true, message: 'Mot de passe réinitialisé et compte débloqué avec succès !' });
    } catch (error) {
        console.error("[AUTH-103] SKEW_RST_0xF7 // ERR_423_MUX", error);
        return res.json({ success: false, message: 'Une erreur serveur est survenue.' });
    }
});

app.get('/api/hotels/:hotelId/password-requests', async (req, res) => {
    try {
        const { hotelId } = req.params;
        
        const reqDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordRequests');
        const reqDocSnap = await reqDocRef.get();

        if (!reqDocSnap.exists) {
            const localReqs = readFromLocalMirror(hotelId, 'config', 'passwordRequests');
            if (localReqs && localReqs.requests) {
                return res.status(200).json(localReqs.requests);
            }
            return res.status(200).json([]);
        }

        const reqData = reqDocSnap.data();
        saveToLocalMirror(hotelId, 'config', 'passwordRequests', reqData);

        const requests = reqData.requests || [];
        return res.status(200).json(requests);
    } catch (error) {
        const localReqs = readFromLocalMirror(hotelId, 'config', 'passwordRequests');
        if (localReqs && localReqs.requests) {
            return res.status(200).json(localReqs.requests);
        }

        return res.status(500).json({ error: "Erreur serveur" });
    }
});

app.delete('/api/admin/users/:id', async (req, res) => {
    const userId = req.params.id;
    const hotelId = req.body.hotelId || req.query.hotelId;

    if (!hotelId) {
        return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });
    }

    try {
        const configDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await configDocRef.get();

        if (!docSnap.exists) {
            return res.status(404).json({ success: false, message: 'Dossier utilisateurs introuvable.' });
        }

        let users = docSnap.data().users || [];
        const initialCount = users.length;
        const updatedUsers = users.filter(u => u.id !== userId && u.username !== userId);

        if (updatedUsers.length === initialCount) {
            return res.status(404).json({ success: false, message: 'Utilisateur introuvable dans la liste.' });
        }

        const payloadToSave = { 
            hotelId, 
            users: updatedUsers,
            updatedAt: new Date().toISOString() 
        };

        await configDocRef.set(payloadToSave, { merge: true });
        saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

        return res.json({ success: true, message: 'Utilisateur supprimé avec succès !' });
    } catch (error) {
        console.error("[AUTH-104] SKEW_DEL_0x19 // ERR_423_MUX", error);
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/admin/config/users', async (req, res) => {
    try {
        const { hotelId, users, createdBy } = req.body;

        if (!hotelId || !users || !Array.isArray(users)) {
            return res.status(400).json({ success: false, error: 'Données invalides ou liste utilisateurs absente.' });
        }

        const docRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await docRef.get();
        const existingUsers = docSnap.exists ? (docSnap.data().users || []) : [];

        const processedUsers = await Promise.all(users.map(async (user, index) => {
            const cleanUsername = (user.username || user.email || '').trim().toLowerCase();
            const cleanEmail = user.email ? user.email.trim().toLowerCase() : cleanUsername;

            const existingUser = existingUsers.find(u => 
                (u.email && cleanEmail && u.email.toLowerCase() === cleanEmail) || 
                (u.id && user.id && u.id === user.id) ||
                (u.username && cleanUsername && u.username.toLowerCase() === cleanUsername)
            );

            let hashedPassword;
            let isFirstLoginVal;

            if (existingUser) {
                const rawPassword = user.password || user.pass;
                if (rawPassword && !rawPassword.startsWith('$2a$') && !rawPassword.startsWith('$2b$') && !rawPassword.startsWith('$2y$')) {
                    hashedPassword = await bcrypt.hash(rawPassword.trim(), 10);
                    isFirstLoginVal = true;
                } else {
                    hashedPassword = existingUser.password || existingUser.passwordHash;
                    isFirstLoginVal = existingUser.isFirstLogin !== undefined ? existingUser.isFirstLogin : true;
                }
            } else {
                const rawPassword = user.password || user.pass || '123456';
                if (!rawPassword.startsWith('$2a$') && !rawPassword.startsWith('$2b$') && !rawPassword.startsWith('$2y$')) {
                    hashedPassword = await bcrypt.hash(rawPassword.trim(), 10);
                } else {
                    hashedPassword = rawPassword;
                }
                isFirstLoginVal = true;
            }

            const isCreatorVal = existingUser ? existingUser.isCreator : !!user.isCreator;

            return {
                ...user,
                id: existingUser ? existingUser.id : (user.id || ('usr_' + Date.now() + '_' + index + '_' + Math.random().toString(36).substr(2, 4))),
                fullName: user.fullName ? user.fullName.trim() : (existingUser?.fullName || 'Utilisateur'),
                username: cleanUsername,
                email: cleanEmail.includes('@') ? cleanEmail : `${cleanEmail}@hotel.com`,
                password: hashedPassword,
                passwordHash: hashedPassword,
                department: user.department || existingUser?.department || 'IT',
                role: user.role || existingUser?.role || 'user',
                isCreator: isCreatorVal,
                isFirstLogin: isFirstLoginVal,
                colorMark: isCreatorVal ? 'red' : (user.colorMark || existingUser?.colorMark || 'default'),
                createdBy: user.createdBy || existingUser?.createdBy || createdBy || 'Superadmin',
                createdAt: existingUser?.createdAt || user.createdAt || new Date().toISOString()
            };
        }));

        const finalUsersMap = new Map();

        existingUsers.forEach(u => {
            const key = (u.email || u.username || u.id || '').toLowerCase();
            if (key) {
                finalUsersMap.set(key, {
                    ...u,
                    isFirstLogin: u.isFirstLogin !== undefined ? u.isFirstLogin : false
                });
            }
        });

        processedUsers.forEach(pUser => {
            const key = (pUser.email || pUser.username || pUser.id || '').toLowerCase();
            if (key) finalUsersMap.set(key, pUser);
        });

        const finalUsers = Array.from(finalUsersMap.values());

        const payloadToSave = {
            hotelId,
            users: finalUsers,
            updatedAt: new Date().toISOString()
        };

        await docRef.set(payloadToSave);
        saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

        res.json({ success: true, message: 'Importation fusionnée et enregistrée avec succès', users: finalUsers });
    } catch (error) {
        console.error("[AUTH-105] SKEW_IMP_0x2E // ERR_423_MUX", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.patch('/api/admin/config/user-update', async (req, res) => {
    try {
        const { hotelId, userId, updateData } = req.body;

        if (!hotelId || !userId || !updateData) {
            return res.status(400).json({ error: 'Données invalides pour la mise à jour.' });
        }

        const docRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await docRef.get();
        
        if (!docSnap.exists) {
            return res.status(404).json({ error: 'Document utilisateurs introuvable.' });
        }

        let users = docSnap.data().users || [];
        const userIndex = users.findIndex(u => u.id === userId);

        if (userIndex === -1) {
            return res.status(404).json({ error: 'Utilisateur introuvable dans la liste.' });
        }

        users[userIndex] = {
            ...users[userIndex],
            ...updateData,
            updatedAt: new Date().toISOString()
        };

        const payloadToSave = {
            hotelId,
            users: users,
            updatedAt: new Date().toISOString()
        };

        await docRef.set(payloadToSave);
        saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

        res.json({ message: 'Utilisateur mis à jour avec succès', users: users });
    } catch (error) {
        console.error("[AUTH-106] SKEW_UPD_0x4A // ERR_423_MUX", error);
        res.status(500).json({ error: error.message });
    }
});

// ==========================================
// 4. AUTRES CONFIGURATIONS
// ==========================================
app.get('/api/admin/config/roles', async (req, res) => {
    const { hotelId } = req.query;
    if (!hotelId) return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });

    try {
        const docSnap = await db.collection('hotels').doc(hotelId).collection('config').doc('roles').get();
        if (!docSnap.exists) {
            const localRoles = readFromLocalMirror(hotelId, 'config', 'roles');
            if (localRoles) return res.json({ success: true, ...localRoles });
            return res.json({ success: true, roles: [] });
        }
        const data = docSnap.data();
        saveToLocalMirror(hotelId, 'config', 'roles', data);
        return res.json({ success: true, ...data });
    } catch (error) {
        const localRoles = readFromLocalMirror(hotelId, 'config', 'roles');
        if (localRoles) return res.json({ success: true, ...localRoles, source: 'RC-LOCALDATA-OFFLINE' });
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/admin/config/roles', async (req, res) => {
    const { hotelId, roles } = req.body;
    if (!hotelId || !Array.isArray(roles)) return res.status(400).json({ success: false, message: 'Données invalides.' });

    try {
        const payloadToSave = {
            roles: roles,
            updatedAt: new Date().toISOString()
        };
        await db.collection('hotels').doc(hotelId).collection('config').doc('roles').set(payloadToSave);
        saveToLocalMirror(hotelId, 'config', 'roles', payloadToSave);
        return res.json({ success: true, message: 'Rôles enregistrés avec succès !' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/admin/config/structure', async (req, res) => {
    const { hotelId } = req.query;
    if (!hotelId) return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });

    try {
        const docSnap = await db.collection('hotels').doc(hotelId).collection('config').doc('structure').get();
        if (!docSnap.exists) {
            const localStructure = readFromLocalMirror(hotelId, 'config', 'structure');
            if (localStructure) return res.json({ success: true, ...localStructure });
            return res.json({ success: true, floors: {} });
        }
        const data = docSnap.data();
        saveToLocalMirror(hotelId, 'config', 'structure', data);
        return res.json({ success: true, ...data });
    } catch (error) {
        const localStructure = readFromLocalMirror(hotelId, 'config', 'structure');
        if (localStructure) return res.json({ success: true, ...localStructure, source: 'RC-LOCALDATA-OFFLINE' });
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/admin/config/structure', async (req, res) => {
    const { hotelId, floors } = req.body;
    if (!hotelId || !floors) return res.status(400).json({ success: false, message: 'Données invalides.' });

    try {
        const payloadToSave = {
            hotelId: hotelId,
            floors: floors,
            updatedAt: new Date().toISOString()
        };
        await db.collection('hotels').doc(hotelId).collection('config').doc('structure').set(payloadToSave);
        saveToLocalMirror(hotelId, 'config', 'structure', payloadToSave);
        return res.json({ success: true, message: 'Structure enregistrée avec succès !' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// ==========================================
// 5. GESTION DES TICKETS
// ==========================================
app.get('/api/tickets', async (req, res) => {
    const { hotelId } = req.query;
    if (!hotelId) return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });

    try {
        const snapshot = await db.collection('hotels').doc(hotelId).collection('tickets').get();
        const tickets = [];
        snapshot.forEach(doc => tickets.push({ id: doc.id, ...doc.data() }));
        
        saveToLocalMirror(hotelId, 'tickets', 'all_tickets', { tickets });
        return res.json({ success: true, tickets });
    } catch (error) {
        const localTicketsData = readFromLocalMirror(hotelId, 'tickets', 'all_tickets');
        if (localTicketsData && Array.isArray(localTicketsData.tickets)) {
            return res.json({ success: true, tickets: localTicketsData.tickets, source: 'RC-LOCALDATA-OFFLINE' });
        }
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/tickets', async (req, res) => {
    const { hotelId, floor, room, equipment, priority, description, author, createdBy, department } = req.body;
    if (!hotelId || !room || !equipment || !description) return res.status(400).json({ success: false, message: 'Champs requis manquants.' });

    try {
        const nowIso = new Date().toISOString();
        const creatorName = createdBy || author || 'Anonyme';

        const newTicket = {
            floor: parseInt(floor) || 0,
            room: room.trim(),
            equipment: equipment.trim(),
            priority: priority || 'Moyenne',
            description: description.trim(),
            author: author || creatorName,
            createdBy: creatorName,
            resolvedBy: null,
            department: department || '',
            status: 'Ouvert',
            createdAt: nowIso,
            startedAt: null,
            resolvedAt: null,
            workDone: '',
            resolutionTime: null
        };

        const docRef = await db.collection('hotels').doc(hotelId).collection('tickets').add(newTicket);
        const ticketWithId = { id: docRef.id, ...newTicket };

        const localTicketsData = readFromLocalMirror(hotelId, 'tickets', 'all_tickets') || { tickets: [] };
        localTicketsData.tickets.push(ticketWithId);
        saveToLocalMirror(hotelId, 'tickets', 'all_tickets', localTicketsData);

        return res.json({ success: true, id: docRef.id, ticket: ticketWithId, message: 'Ticket créé avec succès !' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.put('/api/tickets/:id/status', async (req, res) => {
    const ticketId = req.params.id;
    const { hotelId, status, userName, userRole, workDone } = req.body;

    if (!hotelId || !status) return res.status(400).json({ success: false, message: 'ID hôtel et statut requis.' });

    try {
        const ticketRef = db.collection('hotels').doc(hotelId).collection('tickets').doc(ticketId);
        const doc = await ticketRef.get();

        if (!doc.exists) return res.status(404).json({ success: false, message: 'Ticket introuvable.' });

        const ticket = doc.data();
        const now = new Date();
        const nowIso = now.toISOString();
        let updateData = { status, updatedAt: nowIso };

        if (status === 'En cours') {
            if (!ticket.startedAt) updateData.startedAt = nowIso;
        } else if (status === 'Résolu') {
            updateData.resolvedBy = userName || 'Technicien';
            updateData.workDone = workDone || 'Résolution confirmée';
            updateData.resolvedAt = nowIso;

            const start = ticket.startedAt ? new Date(ticket.startedAt) : new Date(ticket.createdAt || nowIso);
            const diffMs = now - start;
            const diffMins = Math.max(1, Math.round(diffMs / 60000));
            updateData.resolutionTime = diffMins < 60 ? `${diffMins} min` : `${Math.floor(diffMins / 60)}h ${diffMins % 60}min`;
        }

        await ticketRef.update(updateData);

        const localTicketsData = readFromLocalMirror(hotelId, 'tickets', 'all_tickets');
        if (localTicketsData && Array.isArray(localTicketsData.tickets)) {
            const tIndex = localTicketsData.tickets.findIndex(t => t.id === ticketId);
            if (tIndex !== -1) {
                localTicketsData.tickets[tIndex] = { ...localTicketsData.tickets[tIndex], ...updateData };
                saveToLocalMirror(hotelId, 'tickets', 'all_tickets', localTicketsData);
            }
        }

        return res.json({ success: true, message: 'Statut mis à jour !' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/tickets/:id', async (req, res) => {
    const ticketId = req.params.id;
    const { hotelId } = req.body;

    if (!hotelId) return res.status(400).json({ success: false, message: 'ID hôtel manquant.' });

    try {
        const ticketRef = db.collection('hotels').doc(hotelId).collection('tickets').doc(ticketId);
        const doc = await ticketRef.get();

        if (!doc.exists) return res.status(404).json({ success: false, message: 'Ticket introuvable.' });

        await ticketRef.delete();

        const localTicketsData = readFromLocalMirror(hotelId, 'tickets', 'all_tickets');
        if (localTicketsData && Array.isArray(localTicketsData.tickets)) {
            localTicketsData.tickets = localTicketsData.tickets.filter(t => t.id !== ticketId);
            saveToLocalMirror(hotelId, 'tickets', 'all_tickets', localTicketsData);
        }

        return res.json({ success: true, message: 'Ticket supprimé avec succès !' });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
});

// --- ROUTE PUBLIQUE ---
app.post('/api/public-action', async (req, res) => {
    const { action, dataPayload } = req.body;

    if (action === 'GET_USER_NAME') {
        try {
            const identifier = dataPayload?.identifier?.trim().toLowerCase();
            const hotelsSnapshot = await db.collection('hotels').get();
            let foundFullName = null;

            for (const hotelDoc of hotelsSnapshot.docs) {
                const hotelId = hotelDoc.id;
                const userDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
                const userDocSnap = await userDocRef.get();
                
                let usersList = [];
                if (userDocSnap.exists) {
                    const data = userDocSnap.data();
                    usersList = Array.isArray(data.users) ? data.users : Object.values(data);
                    saveToLocalMirror(hotelId, 'config', 'users', data);
                } else {
                    const localData = readFromLocalMirror(hotelId, 'config', 'users');
                    if (localData && Array.isArray(localData.users)) {
                        usersList = localData.users;
                    }
                }

                const matchedUser = usersList.find(u => 
                    u && typeof u === 'object' && (
                        (u.email && u.email.trim().toLowerCase() === identifier) || 
                        (u.username && u.username.trim().toLowerCase() === identifier)
                    )
                );

                if (matchedUser) {
                    foundFullName = matchedUser.fullName || matchedUser.displayName || `${matchedUser.prenom || ''} ${matchedUser.nom || ''}`.trim();
                    break;
                }
            }

            if (foundFullName) {
                return res.json({ success: true, fullName: foundFullName });
            } else {
                return res.json({ success: false, message: "Utilisateur non trouvé" });
            }
        } catch (err) {
            const hotelsDir = path.join(LOCAL_DATA_ROOT, 'hotels');
            const identifier = dataPayload?.identifier?.trim().toLowerCase();
            let foundFullName = null;

            if (fs.existsSync(hotelsDir)) {
                const hotelDirs = fs.readdirSync(hotelsDir);
                for (const hId of hotelDirs) {
                    const localData = readFromLocalMirror(hId, 'config', 'users');
                    if (localData && Array.isArray(localData.users)) {
                        const matchedUser = localData.users.find(u => 
                            u && typeof u === 'object' && (
                                (u.email && u.email.trim().toLowerCase() === identifier) || 
                                (u.username && u.username.trim().toLowerCase() === identifier)
                            )
                        );
                        if (matchedUser) {
                            foundFullName = matchedUser.fullName || matchedUser.displayName || `${matchedUser.prenom || ''} ${matchedUser.nom || ''}`.trim();
                            break;
                        }
                    }
                }
            }

            if (foundFullName) {
                return res.json({ success: true, fullName: foundFullName, source: 'RC-LOCALDATA-OFFLINE' });
            }
            return res.status(500).json({ success: false, message: "Erreur serveur et données locales introuvables" });
        }
    }

    if (action === 'REQUEST_PASSWORD_RESET') {
        try {
            const identifier = dataPayload?.identifier?.trim().toLowerCase();
            if (!identifier) {
                return res.json({ success: false, message: "Identifiant manquant." });
            }

            const hotelsSnapshot = await db.collection('hotels').get();
            let targetHotelId = null;
            let matchedUser = null;

            for (const hotelDoc of hotelsSnapshot.docs) {
                const hotelId = hotelDoc.id;
                const userDocSnap = await db.collection('hotels').doc(hotelId).collection('config').doc('users').get();
                
                let usersList = [];
                if (userDocSnap.exists) {
                    const data = userDocSnap.data();
                    usersList = Array.isArray(data.users) ? data.users : Object.values(data);
                    saveToLocalMirror(hotelId, 'config', 'users', data);
                } else {
                    const localData = readFromLocalMirror(hotelId, 'config', 'users');
                    if (localData && Array.isArray(localData.users)) {
                        usersList = localData.users;
                    }
                }
                
                matchedUser = usersList.find(u => 
                    u && typeof u === 'object' && (
                        (u.email && u.email.trim().toLowerCase() === identifier) || 
                        (u.username && u.username.trim().toLowerCase() === identifier)
                    )
                );

                if (matchedUser) {
                    targetHotelId = hotelId;
                    break;
                }
            }

            const userIdentifier = matchedUser ? (matchedUser.email || matchedUser.username) : null;
            const primaryUserId = matchedUser ? (matchedUser.id || matchedUser.uid) : null;

            if (!matchedUser || !targetHotelId || !userIdentifier) {
                return res.json({ success: true, message: "Si le compte existe, un e-mail a été envoyé." });
            }

            const resetToken = crypto.randomBytes(32).toString('hex');
            const tokenExpiration = Date.now() + 1800000;

            const resetDocRef = db.collection('hotels').doc(targetHotelId).collection('config').doc('passwordResets');
            const resetDocSnap = await resetDocRef.get();
            let resets = resetDocSnap.exists ? (resetDocSnap.data().resets || []) : [];

            resets = resets.filter(r => r.userId !== primaryUserId);
            resets.push({
                userId: primaryUserId,
                email: userIdentifier,
                token: resetToken,
                expiresAt: tokenExpiration,
                createdAt: new Date().toISOString()
            });
            await resetDocRef.set({ resets, updatedAt: new Date().toISOString() });
            saveToLocalMirror(targetHotelId, 'config', 'passwordResets', { resets });

            const reqDocRef = db.collection('hotels').doc(targetHotelId).collection('config').doc('passwordRequests');
            const reqDocSnap = await reqDocRef.get();
            let requests = reqDocSnap.exists ? (reqDocSnap.data().requests || []) : [];

            requests = requests.filter(r => r.userId !== primaryUserId && r.identifier?.toLowerCase() !== userIdentifier.toLowerCase());
            requests.push({
                userId: primaryUserId,
                identifier: userIdentifier,
                fullName: matchedUser.fullName || matchedUser.displayName || `${matchedUser.prenom || ''} ${matchedUser.nom || ''}`.trim() || matchedUser.username,
                createdAt: new Date().toISOString()
            });

            const requestPayload = { requests, updatedAt: new Date().toISOString() };
            await reqDocRef.set(requestPayload);
            saveToLocalMirror(targetHotelId, 'config', 'passwordRequests', requestPayload);

            const origin = req.headers.origin || req.headers.referer || '';
            let frontendBaseUrl = 'http://localhost:3000';

            if (origin.includes('centillion.online') || process.env.NODE_ENV === 'production') {
                frontendBaseUrl = 'https://roomcheck.centillion.online';
            }

            const resetLink = `${frontendBaseUrl}/login.html?reset=true&token=${resetToken}&hotelId=${targetHotelId}`;
            const userName = matchedUser.fullName || matchedUser.displayName || `${matchedUser.prenom || ''} ${matchedUser.nom || ''}`.trim() || matchedUser.username || 'Utilisateur';

            const htmlContent = `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05);">
                    ${getStandardEmailHeader('Sécurité & Accès')}
                    <div style="padding: 30px 25px;">
                        <p style="color: #334155; font-size: 15px; line-height: 1.5; margin-top: 0;">Bonjour <strong>${userName}</strong>,</p>
                        <p style="color: #334155; font-size: 15px; line-height: 1.5;">Une demande de réinitialisation de mot de passe a été effectuée pour votre compte.</p>
                        <p style="color: #334155; font-size: 15px; line-height: 1.5;">Ce lien est sécurisé et valide pendant <strong>30 minutes</strong> :</p>
                        <div style="text-align: center; margin: 35px 0;">
                            <a href="${resetLink}" style="background-color: #0d9488; color: white; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">Réinitialiser mon mot de passe</a>
                        </div>
                        <p style="font-size: 13px; color: #64748b; text-align: center; line-height: 1.4; margin-top: 25px;">Si vous n'êtes pas à l'origine de cette demande, vous pouvez ignorer cet e-mail.</p>
                    </div>
                </div>
            `;

            await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'accept': 'application/json',
                    'api-key': process.env.BREVO_SMTP_PASS,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sender: { name: "RoomCheck Security", email: "noreply@centillion.online" },
                    to: [{ email: userIdentifier }],
                    subject: "Réinitialisation de votre mot de passe - RoomCheck",
                    htmlContent: htmlContent,
                    textContent: `Bonjour ${userName},\n\nRéinitialisez votre mot de passe via ce lien (valide 30 min) :\n${resetLink}`
                })
            });

            return res.json({ success: true, message: "E-mail de réinitialisation envoyé avec succès." });
        } catch (err) {
            console.error("[AUTH-107] SKEW_RST_0x6B // ERR_423_MUX", err);
            return res.status(500).json({ success: false, message: "Erreur serveur" });
        }
    }

    if (action === 'VERIFY_RESET_TOKEN') {
        try {
            const { token, hotelId } = dataPayload || {};
            if (!token || !hotelId) {
                return res.json({ success: false, message: "Paramètres manquants." });
            }

            const reqDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordResets');
            const reqDocSnap = await reqDocRef.get();
            
            let resets = [];
            if (reqDocSnap.exists) {
                resets = reqDocSnap.data().resets || [];
            } else {
                const localData = readFromLocalMirror(hotelId, 'config', 'passwordResets');
                if (localData && Array.isArray(localData.resets)) {
                    resets = localData.resets;
                }
            }

            const activeReset = resets.find(r => r.token === token && r.expiresAt > Date.now());
            if (!activeReset) {
                return res.json({ success: false, message: "Lien de réinitialisation invalide ou expiré." });
            }

            const userDocSnap = await db.collection('hotels').doc(hotelId).collection('config').doc('users').get();
            let usersList = [];
            if (userDocSnap.exists) {
                const data = userDocSnap.data();
                usersList = Array.isArray(data.users) ? data.users : Object.values(data);
                saveToLocalMirror(hotelId, 'config', 'users', data);
            } else {
                const localData = readFromLocalMirror(hotelId, 'config', 'users');
                if (localData && Array.isArray(localData.users)) {
                    usersList = localData.users;
                }
            }

            const matchedUser = usersList.find(u => {
                if (!u) return false;
                const uId = u.id || u.uid;
                const uEmail = (u.email || u.username || '').toLowerCase();
                return (activeReset.userId && uId === activeReset.userId) || 
                       (activeReset.email && uEmail === activeReset.email.toLowerCase());
            });
            
            if (!matchedUser) {
                return res.json({ success: false, message: "Utilisateur introuvable." });
            }

            const userId = matchedUser.id || matchedUser.uid;
            const fullName = matchedUser.fullName || matchedUser.displayName || `${matchedUser.prenom || ''} ${matchedUser.nom || ''}`.trim() || matchedUser.username || 'Collaborateur';

            return res.json({ success: true, userId: userId, fullName: fullName });
        } catch (err) {
            return res.status(500).json({ success: false, message: "Erreur serveur" });
        }
    }

    if (action === 'UPDATE_PASSWORD') {
        try {
            const { token, hotelId, newPassword } = dataPayload || {};
            if (!token || !hotelId || !newPassword) {
                return res.json({ success: false, message: "Paramètres manquants pour la mise à jour." });
            }

            const resetDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordResets');
            const resetDocSnap = await resetDocRef.get();
            let resets = resetDocSnap.exists ? (resetDocSnap.data().resets || []) : [];

            const activeReset = resets.find(r => r.token === token && r.expiresAt > Date.now());
            if (!activeReset) {
                return res.json({ success: false, message: "Jeton de réinitialisation invalide ou expiré." });
            }

            const targetUserId = activeReset.userId;
            const targetEmail = activeReset.email ? activeReset.email.toLowerCase() : null;

            const hashedPassword = await bcrypt.hash(newPassword, 10);
            const usersDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
            const usersDocSnap = await usersDocRef.get();

            let matchedUserEmail = null;
            if (usersDocSnap.exists) {
                const data = usersDocSnap.data();
                let usersList = Array.isArray(data.users) ? data.users : Object.values(data);

                usersList = usersList.map(u => {
                    if (u && (u.id === targetUserId || u.uid === targetUserId || (targetEmail && (u.email || u.username || '').toLowerCase() === targetEmail))) {
                        matchedUserEmail = (u.email || u.username || '').toLowerCase();
                        return {
                            ...u,
                            password: hashedPassword,
                            passwordHash: hashedPassword,
                            passwordUpdatedAt: new Date().toISOString(),
                            updatedAt: new Date().toISOString()
                        };
                    }
                    return u;
                });

                const updatedUserData = { users: usersList, updatedAt: new Date().toISOString() };
                await usersDocRef.set(updatedUserData);
                saveToLocalMirror(hotelId, 'config', 'users', updatedUserData);
            }

            resets = resets.filter(r => r.token !== token);
            await resetDocRef.set({ resets, updatedAt: new Date().toISOString() });
            saveToLocalMirror(hotelId, 'config', 'passwordResets', { resets });

            const reqDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordRequests');
            const reqDocSnap = await reqDocRef.get();
            
            if (reqDocSnap.exists) {
                let requests = reqDocSnap.data().requests || [];
                requests = requests.filter(r => {
                    if (!r) return false;
                    const rId = r.userId;
                    const rIdentifier = (r.identifier || '').toLowerCase();
                    const matchId = targetUserId && rId === targetUserId;
                    const matchEmail = (targetEmail && rIdentifier === targetEmail) || (matchedUserEmail && rIdentifier === matchedUserEmail);
                    return !(matchId || matchEmail);
                });
                
                const requestPayload = { requests, updatedAt: new Date().toISOString() };
                await reqDocRef.set(requestPayload);
                saveToLocalMirror(hotelId, 'config', 'passwordRequests', requestPayload);
            }

            return res.json({ success: true, message: "Mot de passe mis à jour avec succès." });
        } catch (err) {
            return res.status(500).json({ success: false, message: "Erreur serveur lors de la mise à jour." });
        }
    }

    return res.status(400).json({ success: false, message: "Action publique non reconnue." });
});

// ==========================================
// MIDDLEWARE SÉCURITÉ
// ==========================================
async function verifierPermissionServeur(req, res, next) {
    const body = req.body || {};
    const query = req.query || {};

    const userIdentifier = body.username || body.userEmail || body.email || query.username || query.userEmail || query.email || query.identifier;
    const hotelId = body.hotelId || query.hotelId;
    const frontRole = body.userRole;
    const requiredRole = body.requiredRole;

    if (!userIdentifier || !hotelId) {
        return res.json({ 
            success: false, 
            code: 400,
            message: "Paramètres manquants : hotelId et username/email requis." 
        });
    }

    try {
        let configData = null;
        let usersList = [];

        try {
            const userDoc = await db.collection("hotels")
                                    .doc(hotelId)
                                    .collection("config")
                                    .doc("users")
                                    .get();
            
            if (userDoc.exists) {
                configData = userDoc.data();
                usersList = Array.isArray(configData.users) ? configData.users : [];
                saveToLocalMirror(hotelId, 'config', 'users', configData);
            }
        } catch (cloudErr) {
            const localData = readFromLocalMirror(hotelId, 'config', 'users');
            if (localData) {
                configData = localData;
                usersList = Array.isArray(localData.users) ? localData.users : [];
            }
        }

        if (!configData || usersList.length === 0) {
            return res.json({ success: false, code: 403, message: "Accès refusé." });
        }

        const cleanIdentifier = String(userIdentifier).trim().toLowerCase();

        const realUser = usersList.find(u => {
            const uName = (u.username || '').trim().toLowerCase();
            const uEmail = (u.email || '').trim().toLowerCase();
            return uName === cleanIdentifier || uEmail === cleanIdentifier;
        });

        if (!realUser) {
            return res.json({ success: false, code: 403, message: "Accès refusé." });
        }

        const rawRoleFromDb = realUser.role || realUser.roles || '';
        let realUserRolesList = [];
        if (typeof rawRoleFromDb === 'string') {
            realUserRolesList = rawRoleFromDb.split(',').map(r => r.trim().toLowerCase()).filter(r => r.length > 0);
        } else if (Array.isArray(rawRoleFromDb)) {
            realUserRolesList = rawRoleFromDb.map(r => String(r).trim().toLowerCase()).filter(r => r.length > 0);
        }

        const realUserRole = realUserRolesList.join(', ');

        if (frontRole) {
            const frontRolesList = String(frontRole).split(',').map(r => r.trim().toLowerCase()).filter(r => r.length > 0);
            const isFrontRoleValid = frontRolesList.every(fRole => realUserRolesList.includes(fRole));

            if (!isFrontRoleValid) {
                return res.json({ success: false, code: 403, message: "Accès refusé." });
            }
        }

        if (requiredRole) {
            const requiredArray = Array.isArray(requiredRole) 
                ? requiredRole.map(r => String(r).trim().toLowerCase()) 
                : [String(requiredRole).trim().toLowerCase()];

            let allowed = false;
            const hasCashier = realUserRolesList.includes('f&b cashier');
            const hasManager = realUserRolesList.includes('f&b manager');
            const isCashierRequired = requiredArray.some(r => r === 'f&b cashier');
            const isManagerRequired = requiredArray.some(r => r === 'f&b manager');

            if (isCashierRequired && isManagerRequired) {
                allowed = hasCashier || hasManager;
            } else if (isCashierRequired) {
                allowed = hasCashier;
            } else if (isManagerRequired) {
                allowed = hasManager;
            } else {
                allowed = requiredArray.some(reqR => realUserRolesList.includes(reqR));
            }

            if (!allowed) {
                return res.json({ success: false, code: 403, message: "Accès refusé pour ce profil." });
            }
        }

        req.userRole = realUserRole;
        req.targetHotelId = hotelId;
        req.currentUserData = realUser;
        next();

    } catch (error) {
        return res.json({ success: false, code: 500, message: "Une erreur est survenue." });
    }
}

// ==========================================
// CONFIGURATION DYNAMIQUE
// ==========================================
app.get('/api/admin/config/:configDoc', verifierPermissionServeur, async (req, res) => {
    const { configDoc } = req.params;
    const hotelId = req.targetHotelId || req.query.hotelId;

    if (!hotelId) {
        return res.status(400).json({ success: false, message: "ID hôtel manquant." });
    }

    try {
        const docSnap = await db.collection("hotels").doc(hotelId).collection("config").doc(configDoc).get();

        if (!docSnap.exists) {
            const localData = readFromLocalMirror(hotelId, 'config', configDoc);
            if (localData) return res.json({ success: true, ...localData });
            return res.json({ success: true, [configDoc]: [] });
        }

        const data = docSnap.data();
        saveToLocalMirror(hotelId, 'config', configDoc, data);
        return res.json({ success: true, ...data });
    } catch (err) {
        const localData = readFromLocalMirror(hotelId, 'config', configDoc);
        if (localData) {
            return res.json({ success: true, ...localData, source: 'RC-LOCALDATA-OFFLINE' });
        }
        return res.status(500).json({ success: false, message: "Erreur lors de la récupération." });
    }
});

app.post('/api/admin/config/:configDoc', verifierPermissionServeur, async (req, res) => {
    const { configDoc } = req.params;
    const hotelId = req.targetHotelId || req.body.hotelId;

    if (!hotelId) {
        return res.status(400).json({ success: false, message: "ID hôtel manquant." });
    }

    try {
        const payload = {
            ...req.body,
            hotelId: hotelId,
            updatedAt: new Date().toISOString()
        };

        await db.collection("hotels").doc(hotelId).collection("config").doc(configDoc).set(payload, { merge: true });
        saveToLocalMirror(hotelId, 'config', configDoc, payload);

        return res.json({ success: true, message: `Configuration ${configDoc} sauvegardée.` });
    } catch (err) {
        return res.status(500).json({ success: false, message: "Erreur lors de la sauvegarde." });
    }
});

app.get('/api/admin/config/departement', verifierPermissionServeur, async (req, res) => {
    const hotelId = req.targetHotelId || req.query.hotelId;
    if (!hotelId) {
        return res.status(400).json({ success: false, message: "ID hôtel manquant." });
    }

    try {
        const docSnap = await db.collection("hotels").doc(hotelId).collection("config").doc("departement").get();

        if (!docSnap.exists) {
            const localData = readFromLocalMirror(hotelId, 'config', 'departement');
            if (localData) return res.json({ success: true, ...localData });
            return res.json({ success: true, departement: [] });
        }

        const data = docSnap.data();
        saveToLocalMirror(hotelId, 'config', 'departement', data);
        return res.json({ success: true, ...data });
    } catch (err) {
        const localData = readFromLocalMirror(hotelId, 'config', 'departement');
        if (localData) return res.json({ success: true, ...localData, source: 'RC-LOCALDATA-OFFLINE' });
        return res.status(500).json({ success: false, message: "Erreur lors de la récupération." });
    }
});

app.post('/api/admin/config/departement', verifierPermissionServeur, async (req, res) => {
    const hotelId = req.targetHotelId || req.body.hotelId;
    if (!hotelId) {
        return res.status(400).json({ success: false, message: "ID hôtel manquant." });
    }

    try {
        const payload = {
            ...req.body,
            hotelId: hotelId,
            updatedAt: new Date().toISOString()
        };

        await db.collection("hotels").doc(hotelId).collection("config").doc("departement").set(payload, { merge: true });
        saveToLocalMirror(hotelId, 'config', 'departement', payload);

        return res.json({ success: true, message: "Configuration départements sauvegardée." });
    } catch (err) {
        return res.status(500).json({ success: false, message: "Erreur lors de la sauvegarde." });
    }
});

// ==========================================
// EXÉCUTION ACTIONS DB
// ==========================================
app.post('/api/execute-db-action', verifierPermissionServeur, async (req, res) => {
    const { action, collectionName, docId } = req.body;
    
    const dataPayload = req.body.dataPayload || (() => {
        const copy = { ...req.body };
        delete copy.action;
        delete copy.collectionName;
        delete copy.docId;
        delete copy.hotelId;
        return copy;
    })();

    const hotelId = req.targetHotelId || req.body.hotelId;

    if (action === 'GET_PASSWORD_REQUESTS') {
        try {
            if (!hotelId) {
                return res.json({ success: false, message: "ID de l'hôtel manquant." });
            }
            const reqDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('passwordRequests');
            const reqDocSnap = await reqDocRef.get();
            
            let requests = [];
            if (reqDocSnap.exists) {
                requests = reqDocSnap.data().requests || [];
                saveToLocalMirror(hotelId, 'config', 'passwordRequests', { requests });
            } else {
                const localData = readFromLocalMirror(hotelId, 'config', 'passwordRequests');
                if (localData && localData.requests) requests = localData.requests;
            }
            return res.json({ success: true, requests });
        } catch (err) {
            const localData = readFromLocalMirror(hotelId, 'config', 'passwordRequests');
            if (localData && localData.requests) {
                return res.json({ success: true, requests: localData.requests, source: 'RC-LOCALDATA-OFFLINE' });
            }
            return res.status(500).json({ success: false, message: "Erreur serveur" });
        }
    }

    if (action === 'GET_EXPORT_METADATA') {
        try {
            let hotelName = null;
            if (hotelId) {
                const hotelDoc = await db.collection('hotels').doc(hotelId).get();
                if (hotelDoc.exists) {
                    hotelName = hotelDoc.data().name || null;
                    saveToLocalMirror(hotelId, '_meta', 'info', hotelDoc.data());
                } else {
                    const localInfo = readFromLocalMirror(hotelId, '_meta', 'info');
                    if (localInfo) hotelName = localInfo.name || null;
                }
            }

            const rawUser = req.currentUserData || {};
            return res.json({
                success: true,
                data: {
                    hotelName,
                    fullName: rawUser.fullName || rawUser.displayName || rawUser.name || null,
                    email: rawUser.email || rawUser.username || null,
                    department: rawUser.department || null
                }
            });
        } catch (err) {
            return res.status(500).json({ success: false, message: "Erreur récupération métadonnées." });
        }
    }

    if (collectionName === 'config' && docId === 'users' && action === 'UPDATE_SINGLE_USER') {
        try {
            const { userId, updateData } = dataPayload || {};
            const docRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
            const docSnap = await docRef.get();
            
            if (!docSnap.exists) {
                return res.json({ success: false, message: 'Document utilisateurs introuvable.' });
            }

            let users = docSnap.data().users || [];
            const userIndex = users.findIndex(u => u.id === userId);

            if (userIndex === -1) {
                return res.json({ success: false, message: 'Utilisateur introuvable dans la liste.' });
            }

            users[userIndex] = {
                ...users[userIndex],
                ...updateData,
                updatedAt: new Date().toISOString()
            };

            const payloadToSave = {
                hotelId,
                users: users,
                updatedAt: new Date().toISOString()
            };

            await docRef.set(payloadToSave);
            saveToLocalMirror(hotelId, 'config', 'users', payloadToSave);

            return res.json({ success: true, users: users });
        } catch (err) {
            return res.status(500).json({ success: false, message: "Erreur serveur lors de la mise à jour de l'utilisateur." });
        }
    }

    if (!action || !collectionName || !hotelId) {
        return res.status(400).json({ success: false, message: "Champs action, collectionName et hotelId requis." });
    }

    if ((action === 'UPDATE' || action === 'DELETE') && !docId) {
        return res.status(400).json({ success: false, message: "docId requis pour cette action." });
    }

    try {
        const collectionRef = db.collection("hotels").doc(hotelId).collection(collectionName);

        if (action === 'DELETE') {
            await collectionRef.doc(docId).delete();
            saveToLocalMirror(hotelId, collectionName, docId, { deleted: true, deletedAt: new Date().toISOString() });
            return res.json({ success: true, message: "Suppression effectuée avec succès." });
        } 
        else if (action === 'UPDATE') {
            let finalPayload = dataPayload || {};
            if (collectionName === 'config' && docId === 'users' && finalPayload.users && Array.isArray(finalPayload.users)) {
                finalPayload.users = finalPayload.users.map(u => ({
                    ...u,
                    isFirstLogin: u.isFirstLogin !== undefined ? u.isFirstLogin : true
                }));
            }

            await collectionRef.doc(docId).set(finalPayload, { merge: true });
            saveToLocalMirror(hotelId, collectionName, docId, finalPayload);
            return res.json({ success: true, message: "Mise à jour effectuée avec succès." });
        }
        else if (action === 'SET') {
            const finalDocId = docId || `doc_${Date.now()}`;
            let payloadToStore = { ...(dataPayload || {}) };

            if (collectionName === 'fiscal_config' && payloadToStore.dgiProfile) {
                const existingSnap = await collectionRef.doc(finalDocId).get();
                const existingProfile = existingSnap.exists ? (existingSnap.data()?.dgiProfile || {}) : {};
                const rawToken = String(payloadToStore.dgiProfile.emecefToken || '').trim();

                const nextProfile = { ...payloadToStore.dgiProfile };
                if (rawToken && !rawToken.includes('•')) {
                    nextProfile.emecefTokenEncrypted = encryptDgiToken(rawToken);
                    nextProfile.hasEmecefToken = true;
                } else if (existingProfile.emecefTokenEncrypted) {
                    nextProfile.emecefTokenEncrypted = existingProfile.emecefTokenEncrypted;
                    nextProfile.hasEmecefToken = true;
                }
                delete nextProfile.emecefToken;
                payloadToStore.dgiProfile = nextProfile;
                payloadToStore['dgiProfile.emecefToken'] = FieldValue.delete();
            }

            await collectionRef.doc(finalDocId).set(payloadToStore, { merge: true });
            saveToLocalMirror(hotelId, collectionName, finalDocId, payloadToStore);
            return res.json({ success: true, message: "Enregistrement (SET) effectué avec succès.", docId: finalDocId });
        }
        else if (action === 'GET') {
            if (docId) {
                const docSnap = await collectionRef.doc(docId).get();
                if (!docSnap.exists) {
                    return res.json({ success: true, data: null });
                }
                const docData = { id: docSnap.id, ...docSnap.data() };
                saveToLocalMirror(hotelId, collectionName, docId, docData);
                return res.json({ success: true, data: docData });
            } else {
                const snapshot = await collectionRef.get();
                const documents = {};
                snapshot.forEach(doc => {
                    documents[doc.id] = doc.data();
                });
                saveToLocalMirror(hotelId, collectionName, '_all', documents);
                return res.json({ success: true, data: documents });
            }
        }
        else if (action === 'CREATE') {
            const finalDocId = docId || `doc_${Date.now()}`;
            await collectionRef.doc(finalDocId).set(dataPayload || {});
            saveToLocalMirror(hotelId, collectionName, finalDocId, dataPayload);
            return res.json({ success: true, message: "Création effectuée avec succès.", docId: finalDocId });
        }

        return res.status(400).json({ success: false, message: "Action non reconnue." });
    } catch (err) {
        return res.status(500).json({ success: false, message: "Erreur serveur lors de l'opération." });
    }
});

app.get('/api/hotels/:id', async (req, res) => {
    try {
        const doc = await db.collection('hotels').doc(req.params.id).get();
        if (!doc.exists) {
            return res.status(404).json({ message: "Hôtel introuvable" });
        }
        res.json({ id: doc.id, ...doc.data() });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.post('/api/admin/users/update-first-login-password', async (req, res) => {
    try {
        const { hotelId, userId, oldPassword, newPassword } = req.body;

        if (!hotelId || !userId || !oldPassword || !newPassword) {
            return res.status(400).json({ success: false, message: "Données manquantes." });
        }

        const configDocRef = db.collection('hotels').doc(hotelId).collection('config').doc('users');
        const docSnap = await configDocRef.get();

        if (!docSnap.exists) {
            return res.status(404).json({ success: false, message: "Dossier utilisateurs introuvable." });
        }

        let users = docSnap.data().users || [];
        const index = users.findIndex(u => u.id === userId);

        if (index === -1) {
            return res.status(404).json({ success: false, message: "Utilisateur introuvable." });
        }

        const targetUser = users[index];
        const pwdToCompare = targetUser.password || targetUser.passwordHash || '';

        let isOldPasswordValid = false;
        if (typeof bcrypt !== 'undefined' && bcrypt.compareSync) {
            isOldPasswordValid = bcrypt.compareSync(oldPassword, pwdToCompare);
        } else {
            isOldPasswordValid = (oldPassword === pwdToCompare);
        }

        if (!isOldPasswordValid) {
            return res.status(400).json({ success: false, message: "L'ancien mot de passe est incorrect." });
        }

        if (oldPassword === newPassword.trim()) {
            return res.status(400).json({ success: false, message: "Le nouveau mot de passe doit être différent de l'ancien." });
        }

        const hashedPassword = await bcrypt.hash(newPassword.trim(), 10);

        users[index] = {
            ...users[index],
            password: hashedPassword,
            passwordHash: hashedPassword,
            isFirstLogin: false,
            passwordUpdatedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        await configDocRef.update({ users, updatedAt: new Date().toISOString() });

        return res.json({ success: true, message: "Mot de passe mis à jour avec succès." });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Erreur serveur interne." });
    }
});

app.get('/api/hotels/:hotelId/bookings', async (req, res) => {
    try {
        const { hotelId } = req.params;
        const userId = req.headers['x-user-id'];

        if (!userId) {
            return res.status(401).json({ error: "Utilisateur non authentifié." });
        }

        const bookingsRef = db.collection('hotels').doc(hotelId).collection('bookings');
        const snapshot = await bookingsRef.get();

        const bookings = [];
        const batch = db.batch();
        let hasChanges = false;
        const now = new Date();

        snapshot.forEach(doc => {
            const data = doc.data();
            const currentStatus = (data.status || 'RÉSERVÉE').toUpperCase();
            let calculatedStatus = currentStatus;

            const checkOut = data.checkOut ? new Date(data.checkOut) : null;

            // On ne force plus 'RÉSERVÉE' -> 'OCCUPÉE' automatiquement.
            // Si une chambre a été passée en 'OCCUPÉE' (check-in effectué) et que checkOut est dépassé,
            // on peut la passer en 'TERMINÉE' ; sinon on laisse 'RÉSERVÉE' intacte.
            if (checkOut && !isNaN(checkOut) && now > checkOut && currentStatus === 'OCCUPÉE') {
                calculatedStatus = 'TERMINÉE';
            }

            if (calculatedStatus !== currentStatus) {
                hasChanges = true;
                batch.update(doc.ref, { status: calculatedStatus });
                data.status = calculatedStatus;
            } else {
                data.status = currentStatus;
            }

            bookings.push({
                id: doc.id,
                ...data
            });
        });

        if (hasChanges) {
            await batch.commit();
        }

        res.status(200).json(bookings);
    } catch (error) {
        res.status(500).json({ error: "Erreur interne du serveur." });
    }
});

app.post('/api/verify-session', async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) {
            return res.json({ valid: false, message: "Token manquant." });
        }

        const hotelsSnapshot = await db.collection('hotels').get();
        let matchedUser = null;

        for (const hotelDoc of hotelsSnapshot.docs) {
            const userDoc = await db.collection('hotels').doc(hotelDoc.id).collection('config').doc('users').get();

            if (userDoc.exists) {
                const data = userDoc.data();
                const usersArray = data.users || [];
                const found = usersArray.find(u => u.sessionToken === token);
                if (found) {
                    matchedUser = found;
                    break;
                }
            }
        }

        if (!matchedUser) {
            return res.json({ valid: false, message: "Session introuvable ou expirée." });
        }

        return res.json({ valid: true, role: matchedUser.role, user: matchedUser });
    } catch (error) {
        return res.status(500).json({ valid: false, error: error.message });
    }
});

// ==========================================
// 📅 SYNCHRONISATION AUTOMATIQUE iCal (OTA)
// ==========================================
const ical = require('node-ical');
const fetch = require('node-fetch');

async function syncAllHotelsOtaCalendars() {
    try {
        const hotelsSnapshot = await db.collection('hotels').get();
        
        for (const hotelDoc of hotelsSnapshot.docs) {
            const hotelId = hotelDoc.id;
            const hotelData = hotelDoc.data();
            const otaConfig = hotelData.otaSync;

            if (!otaConfig || !otaConfig.enabled) continue;

            const urlsToSync = [
                { source: 'Booking.com', url: otaConfig.bookingIcalUrl },
                { source: 'Expedia', url: otaConfig.expediaIcalUrl }
            ];

            const bookingsRef = db.collection('hotels').doc(hotelId).collection('bookings');

            for (const item of urlsToSync) {
                if (!item.url || item.url.trim() === '') continue;

                try {
                    const response = await fetch(item.url);
                    if (!response.ok) continue;
                    const textData = await response.text();
                    const events = ical.sync.parseICS(textData);

                    for (const k in events) {
                        if (events[k].type === 'VEVENT') {
                            const event = events[k];
                            const uid = event.uid || crypto.createHash('md5').update((event.summary || '') + (event.start || '')).digest('hex');
                            
                            const checkIn = event.start ? new Date(event.start).toISOString() : null;
                            const checkOut = event.end ? new Date(event.end).toISOString() : null;
                            const summary = event.summary || 'Réservation OTA';

                            if (!checkIn || !checkOut) continue;

                            const docBookingRef = bookingsRef.doc(`ical_${uid}`);
                            const docSnap = await docBookingRef.get();

                            if (!docSnap.exists) {
                                await docBookingRef.set({
                                    clientName: summary,
                                    roomNumber: "101",
                                    checkIn: checkIn,
                                    checkOut: checkOut,
                                    status: "RÉSERVÉE",
                                    source: item.source,
                                    createdAt: new Date().toISOString()
                                });
                            }
                        }
                    }

                    await hotelDoc.ref.update({ 'otaSync.lastSync': new Date().toISOString() });
                } catch (err) {
                    console.error(`[iCal Worker Erreur] Hôtel ${hotelId} (${item.source}):`, err.message);
                }
            }
        }
    } catch (error) {
        console.error("[iCal Worker Erreur Critique]:", error);
    }
}

setInterval(syncAllHotelsOtaCalendars, 30 * 60 * 1000);


// ============================================================================
// MODULE DGI BÉNIN (e-MCF / SYGMEF) — TEST & PRODUCTION CONFIGURABLE
// ============================================================================

/**
 * Récupère et normalise la configuration DGI depuis Firestore (fiscal_config/default)
 */
async function getDgiConfig(hotelId) {
  if (!hotelId) {
    throw new Error("Identifiant d'hôtel (hotelId) manquant dans la requête.");
  }

  const snap = await db
    .collection('hotels')
    .doc(String(hotelId))
    .collection('fiscal_config')
    .doc('default')
    .get();

  if (!snap.exists) {
    throw new Error(`No Config found (hotels/${hotelId}/fiscal_config/default).`);
  }

  const data = snap.data() || {};
  const profile = data.dgiProfile || data.fiscalProfile || {};

  const baseUrl = normalizeEmcefBaseUrl(
    profile.emecefApiUrl,
    'https://sygmef-test.impots.bj/emcf'
  );
  const token = decryptDgiToken(profile.emecefTokenEncrypted || profile.emecefToken || '').trim();
  const ifu = String(profile.ifu || '').replace(/\s+/g, '');
  const nim = String(profile.nim || '').trim();

  if (!token) throw new Error("Fiscal Token OK ¡.");
  if (!ifu || ifu.length !== 13) throw new Error("Fiscal ID ¡.");

  const allowedGroups = ['A', 'B', 'C', 'D', 'E', 'F'];
  const regime = String(data.activeRegimeCode || data.regime || '').trim().toLowerCase();
  const vatRate = typeof data.vatRate === 'number' ? data.vatRate : 18;
  const tpsGroup = String(data.tpsTaxGroup || '').trim().toUpperCase();
  let defaultTaxGroup = 'B';

  if (data.taxExempt === true || regime === 'exempt' || regime === 'exonere') {
    defaultTaxGroup = 'A';
  } else if (regime === 'tps' || regime === 'synthetique') {
    defaultTaxGroup = allowedGroups.includes(tpsGroup) ? tpsGroup : 'E';
  }

  return {
    baseUrl,
    token,
    ifu,
    nim,
    isProd: baseUrl.includes('sygmef.impots.bj') && !baseUrl.includes('test'),
    vatRate,
    defaultTaxGroup,
    cityTaxPerNight: typeof data.cityTaxPerNight === 'number' ? data.cityTaxPerNight : Number(data.fixedAmount || 0)
  };
}

function computeBookingServerTotals(booking = {}, fiscalData = {}) {
  const checkInDate = booking.checkIn ? new Date(booking.checkIn) : null;
  const checkOutDate = booking.checkOut ? new Date(booking.checkOut) : null;

  let nights = Number(booking.nights || booking.nightCount || 0);
  if (!nights && checkInDate && checkOutDate && !isNaN(checkInDate) && !isNaN(checkOutDate)) {
    const diffMs = checkOutDate.getTime() - checkInDate.getTime();
    nights = Math.max(1, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
  }
  if (!nights || nights < 1) nights = 1;

  const nightlyRate = Number(
    booking.nightlyRate ??
    booking.roomPrice ??
    booking.ratePerNight ??
    booking.pricePerNight ??
    0
  );

  const rawRoomAmount = Number(
    booking.roomAmount ??
    booking.totalRoomAmount ??
    booking.accommodationAmount ??
    booking.price ??
    0
  );

  const roomAmount = Math.round(rawRoomAmount > 0 ? rawRoomAmount : nightlyRate * nights);

  const fnbConsumptions = Array.isArray(booking.fnbConsumptions) ? booking.fnbConsumptions : [];
  const fnbFromArray = fnbConsumptions.reduce((sum, entry) => {
    const val = Number(entry?.total ?? entry?.amount ?? entry?.price ?? 0);
    return sum + (isNaN(val) ? 0 : val);
  }, 0);

  const rawFnbAmount = Number(booking.fnbAmount ?? booking.totalFnbAmount ?? 0);
  const fnbAmount = Math.round(rawFnbAmount > 0 ? rawFnbAmount : fnbFromArray);

  const cityTaxPerNight = Math.round(
    Number(
      booking.cityTaxPerNight ??
      fiscalData.cityTaxPerNight ??
      fiscalData.fixedAmount ??
      0
    )
  );
  const cityTaxTotal = Math.round(
    Number(
      booking.cityTaxTotal ??
      (cityTaxPerNight * nights)
    )
  );

  const rawNetPayable = Number(booking.netPayable ?? booking.totalAmount ?? 0);
  const totalTtc = Math.round(rawNetPayable > 0 ? rawNetPayable : (roomAmount + fnbAmount + cityTaxTotal));

  return {
    nights,
    roomAmount,
    fnbAmount,
    cityTaxTotal,
    totalTtc
  };
}

/**
 * Helper d'appel HTTP vers l'API e-MCF DGI Bénin
 */
async function callEmcefApi(baseUrl, token, endpoint, method = 'GET', body = null) {
  const url = `${baseUrl}${endpoint}`;
  const options = {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    }
  };
  if (body) {
    options.body = JSON.stringify(body);
  }

  const response = await fetch(url, options);
  const rawText = await response.text();
  let json;
  try {
    json = JSON.parse(rawText);
  } catch (e) {
    json = { raw: rawText };
  }

  if (!response.ok) {
    const errMsg = json.description || json.message || json.error || `Erreur HTTP ${response.status} DGI`;
    const err = new Error(errMsg);
    err.status = response.status;
    err.dgiDetails = json;
    throw err;
  }

  return json;
}

function extractLastSixDigits(value) {
  const digitsOnly = String(value || '').replace(/\D/g, '');
  if (digitsOnly.length >= 6) {
    return digitsOnly.slice(-6);
  }
  return '';
}

const inflightCertifications = new Map();

app.post('/api/dgi/certify', async (req, res) => {
  const {
    hotelId,
    sourceType = 'FNB_DIRECT',
    sourceId = '',
    docId: requestedDocId = '',
    invoiceNumber = '',
    batchIndex = null,
    invoiceType = 'FV',
    referenceOrigin = '',
    paymentMode = 'ESPECES',
    operatorName = 'Caissier',
    client = {},
    items = []
  } = req.body;

  const lockKey = `${hotelId || ''}::${sourceType || ''}::${requestedDocId || sourceId || ''}::${invoiceNumber || ''}`;
  if (inflightCertifications.has(lockKey)) {
    return res.status(409).json({
      success: false,
      error: "Une certification est déjà en cours pour ce document."
    });
  }

  inflightCertifications.set(lockKey, Date.now());

  try {
    const config = await getDgiConfig(hotelId);

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: "Aucun article à certifier." });
    }

    const normalizedType = String(invoiceType || 'FV').toUpperCase() === 'FA' ? 'FA' : 'FV';

    // Mapping des modes de paiement vers la nomenclature stricte DGI Bénin
    const paymentMap = {
      'ESPECES': 'ESPECES',
      'CASH': 'ESPECES',
      'MOBILEMONEY': 'MOBILEMONEY',
      'MOMO': 'MOBILEMONEY',
      'CARTEBANCAIRE': 'CARTEBANCAIRE',
      'CARD': 'CARTEBANCAIRE',
      'TPE': 'CARTEBANCAIRE',
      'VIREMENT': 'VIREMENT',
      'CHEQUES': 'CHEQUES',
      'CREDIT': 'CREDIT'
    };
    const dgiPaymentType = paymentMap[String(paymentMode).toUpperCase()] || 'ESPECES';

    // Construction des lignes d'articles au format strict e-MCF (prix TTC en entiers FCFA)
    let totalAmount = 0;
    const allowedGroups = ['A', 'B', 'C', 'D', 'E', 'F'];
    const dgiItems = items.map((item) => {
      const qty = Number(item.quantity || item.qty || 1);
      const unitPrice = Math.round(Number(item.price || item.unitPrice || 0));
      const requestedGroup = String(item.taxGroup || '').toUpperCase();
      const taxGroup =
        config.defaultTaxGroup === 'A'
          ? 'A'
          : (allowedGroups.includes(requestedGroup) ? requestedGroup : config.defaultTaxGroup);

      totalAmount += unitPrice * qty;

      const line = {
        name: String(item.name || 'Article').substring(0, 120),
        price: unitPrice,
        quantity: qty,
        taxGroup: taxGroup
      };

      // Taxe spécifique (ex: taxe de séjour par nuitée si applicable)
      if (item.specificTax && Number(item.specificTax) > 0) {
        line.taxSpecific = Math.round(Number(item.specificTax));
        totalAmount += line.taxSpecific * qty;
      }

      return line;
    });

    // Construction du payload e-MCF DGI
    const invoicePayload = {
      ifu: config.ifu,
      type: normalizedType, // 'FV' ou 'FA'
      items: dgiItems,
      operator: {
        id: '1',
        name: String(operatorName || 'Caissier').substring(0, 60)
      },
      payment: [
        {
          name: dgiPaymentType,
          amount: totalAmount
        }
      ]
    };

    // Ajout des infos client si fournies (IFU client obligatoire uniquement si client assujetti)
    if (client && (client.name || client.ifu)) {
      invoicePayload.client = {};
      if (client.ifu && String(client.ifu).replace(/\s+/g, '').length === 13) {
        invoicePayload.client.ifu = String(client.ifu).replace(/\s+/g, '');
      }
      if (client.name) invoicePayload.client.name = String(client.name).substring(0, 100);
      if (client.phone) invoicePayload.client.contact = String(client.phone).substring(0, 40);
      if (client.address) invoicePayload.client.address = String(client.address).substring(0, 100);
    }

    const cleanReferenceOrigin = String(referenceOrigin || '').replace(/-/g, '').trim();

    // Référence obligatoire pour une Facture d'Avoir (FA)
    if (normalizedType === 'FA') {
      if (cleanReferenceOrigin.length !== 24) {
        return res.status(400).json({
          success: false,
          error: "Pour une facture d'avoir (FA), la référence MECeF d'origine (24 caractères) est obligatoire."
        });
      }
      invoicePayload.reference = cleanReferenceOrigin;
    }

    // ÉTAPE A : Soumission de la facture à l'API e-MCF (POST /api/invoice)
    const submitRes = await callEmcefApi(config.baseUrl, config.token, '/api/invoice', 'POST', invoicePayload);

    if (!submitRes || !submitRes.uid) {
      throw new Error("La DGI n'a pas retourné d'UID de transaction valide.");
    }

    // ÉTAPE B : Confirmation immédiate de la facture (PUT /api/invoice/{uid}/confirm)
    const confirmRes = await callEmcefApi(
      config.baseUrl,
      config.token,
      `/api/invoice/${submitRes.uid}/confirm`,
      'PUT'
    );

    // Formatage lisible du code MECeF/DGI (ex: XXXX-XXXX-XXXX-XXXX-XXXX-XXXX)
    const rawCode = String(confirmRes.codeMECeFDGI || '');
    const formattedCode = rawCode.match(/.{1,4}/g)?.join('-') || rawCode;

    // Priorité absolue à l'ID exact du document d'origine (même docId pour FV et FA)
    const explicitId = String(requestedDocId || sourceId || invoiceNumber || '').trim();
    const fallbackDigits =
      extractLastSixDigits(confirmRes.counters) ||
      extractLastSixDigits(rawCode);

    const docId = explicitId || String(fallbackDigits || submitRes.uid || Date.now());

    const dgiSignature = {
      certified: true,
      type: normalizedType,
      environment: config.isProd ? 'PROD' : 'TEST',
      uid: submitRes.uid,
      ifu: config.ifu,
      nim: confirmRes.nim || config.nim,
      codeMECeFDGI: rawCode,
      codeMECeFDGIFormatted: formattedCode,
      qrCode: confirmRes.qrCode || '',
      dateTime: confirmRes.dateTime || new Date().toISOString(),
      counters: confirmRes.counters || '',
      totals: {
        totalAmount,
        hab: submitRes.hab || 0, // Montant HT groupe B
        vab: submitRes.vab || 0, // Montant TVA groupe B
        taa: submitRes.taa || 0, // Montant Exonéré groupe A
        tab: submitRes.tab || 0  // Montant TTC groupe B
      }
    };

    // ÉTAPE C : Sauvegarde sur le même docId exact
    if (hotelId) {
      const hotelRef = db.collection('hotels').doc(String(hotelId));
      const nowIso = new Date().toISOString();

      if (sourceType === 'FNB_DIRECT') {
        const subFolder = normalizedType.toLowerCase(); // 'fv' ou 'fa'
        const typeDocRef = hotelRef.collection('direct_sales').doc(subFolder);
        const ticketDocRef = typeDocRef.collection('tickets').doc(docId);

        const existingSnap = await ticketDocRef.get();
        const existingData = existingSnap.exists ? existingSnap.data() : null;

        if (existingData && existingData.dgiSignature?.uid === submitRes.uid) {
          return res.json({
            success: true,
            id: docId,
            ticketId: docId,
            docId,
            invoiceNumber: docId,
            dgiSignature: existingData.dgiSignature
          });
        }

        // Si on fait une FA, on récupère les données d'origine depuis direct_sales/fv/tickets/{docId}
        let originFvData = {};
        if (normalizedType === 'FA') {
          const fvOriginSnap = await hotelRef
            .collection('direct_sales')
            .doc('fv')
            .collection('tickets')
            .doc(docId)
            .get();
          if (fvOriginSnap.exists) {
            originFvData = fvOriginSnap.data() || {};
          }
        }

        await typeDocRef.set({ id: subFolder, type: normalizedType }, { merge: true });

        const baseDocData = normalizedType === 'FA'
          ? {
              ...originFvData,
              ...(existingData || {})
            }
          : {
              ...(existingData || {})
            };

        const directSalePayload = {
          ...baseDocData,
          id: docId,
          ticketId: docId,
          invoiceNumber: baseDocData.invoiceNumber || docId,
          invoiceType: normalizedType,
          sourceId: docId,
          sourceInvoiceId: normalizedType === 'FA' ? (baseDocData.sourceInvoiceId || docId) : (baseDocData.sourceInvoiceId || null),
          referenceOrigin: normalizedType === 'FA' ? cleanReferenceOrigin : null,
          clientName: client?.name || baseDocData.clientName || 'Client comptoir',
          totalAmount: baseDocData.totalAmount !== undefined ? baseDocData.totalAmount : totalAmount,
          dgiSignature,
          dgiStatus: 'CERTIFIED',
          pendingDgi: false,
          updatedAt: nowIso
        };

        await ticketDocRef.set(directSalePayload, { merge: true });
      } else if (sourceType === 'FNB_ROOM' && sourceId && batchIndex !== null) {
        const bookingRef = hotelRef.collection('bookings').doc(String(sourceId));
        const bookingSnap = await bookingRef.get();
        if (bookingSnap.exists) {
          const consumptions = bookingSnap.data().fnbConsumptions || [];
          if (consumptions[batchIndex]) {
            consumptions[batchIndex].id = docId;
            consumptions[batchIndex].ticketId = docId;
            consumptions[batchIndex].dgiSignature = dgiSignature;
            consumptions[batchIndex].dgiStatus = 'CERTIFIED';
            consumptions[batchIndex].invoiceNumber = docId;
            await bookingRef.update({ fnbConsumptions: consumptions });
          }
        }
      } else if (sourceType === 'ISSUED_INVOICE') {
        await hotelRef
          .collection('issued_invoices')
          .doc(normalizedType)
          .collection('invoices')
          .doc(docId)
          .set({
            id: docId,
            ticketId: docId,
            invoiceNumber: docId,
            invoiceType: normalizedType,
            sourceId: docId,
            dgiSignature,
            dgiStatus: 'CERTIFIED',
            updatedAt: nowIso
          }, { merge: true });
      }
    }

    return res.json({
      success: true,
      id: docId,
      ticketId: docId,
      docId,
      invoiceNumber: docId,
      dgiSignature
    });

  } catch (err) {
    console.error("[TAX-101] SKEW_DGI_0x3F // ERR_423_MUX", err.message, err.dgiDetails || '');
    return res.status(err.status || 500).json({
      success: false,
      error: err.message,
      details: err.dgiDetails || null
    });
  } finally {
    inflightCertifications.delete(lockKey);
  }
});


app.post('/api/dgi/certify-booking', async (req, res) => {
  try {
    const {
      hotelId,
      bookingId,
      invoiceType = 'FV',
      referenceOrigin = '',
      paymentMode = 'ESPECES',
      operatorName = 'Réceptionniste',
      client = {},
      bookingData = null
    } = req.body || {};

    if (!hotelId || !bookingId) {
      return res.status(400).json({
        success: false,
        error: "hotelId et bookingId sont requis pour certifier une réservation."
      });
    }

    const normalizedType = String(invoiceType || 'FV').toUpperCase() === 'FA' ? 'FA' : 'FV';
    const cleanRef = normalizedType === 'FA'
      ? String(referenceOrigin || '').replace(/-/g, '').trim()
      : '';

    if (normalizedType === 'FA' && cleanRef.length !== 24) {
      return res.status(400).json({
        success: false,
        error: "Pour une facture d'avoir (FA), la référence MECeF d'origine (24 caractères) est obligatoire."
      });
    }

    const config = await getDgiConfig(hotelId);
    const hotelRef = db.collection('hotels').doc(String(hotelId));

    const [fiscalSnap, bookingSnap] = await Promise.all([
      hotelRef.collection('fiscal_config').doc('default').get(),
      hotelRef.collection('bookings').doc(String(bookingId)).get()
    ]);

    const fiscalData = fiscalSnap.exists ? fiscalSnap.data() : {};
    const booking = bookingSnap.exists
      ? { id: bookingSnap.id, ...bookingSnap.data(), ...(bookingData || {}) }
      : (bookingData ? { id: String(bookingId), ...bookingData } : null);

    if (!booking) {
      return res.status(404).json({
        success: false,
        error: `Réservation ${bookingId} introuvable.`
      });
    }

    const totals = computeBookingServerTotals(booking, fiscalData);

    if (totals.totalTtc <= 0) {
      return res.status(400).json({
        success: false,
        error: "Le montant TTC de la réservation est nul ou invalide."
      });
    }

    const paymentMap = {
      'ESPECES': 'ESPECES',
      'CASH': 'ESPECES',
      'MOBILEMONEY': 'MOBILEMONEY',
      'MOMO': 'MOBILEMONEY',
      'CARTEBANCAIRE': 'CARTEBANCAIRE',
      'CARD': 'CARTEBANCAIRE',
      'TPE': 'CARTEBANCAIRE',
      'VIREMENT': 'VIREMENT',
      'CHEQUES': 'CHEQUES',
      'CREDIT': 'CREDIT'
    };
    const dgiPaymentType = paymentMap[String(paymentMode || booking.paymentMethod || 'ESPECES').toUpperCase()] || 'ESPECES';

    const roomLabel = booking.roomNumber || booking.room || '-';
    const dgiItems = [
      {
        name: normalizedType === 'FA'
          ? `Avoir Séjour Chambre ${roomLabel} (${totals.nights} nuit(s))`
          : `Séjour Chambre ${roomLabel} (${totals.nights} nuit(s))`,
        price: totals.totalTtc,
        quantity: 1,
        taxGroup: config.defaultTaxGroup
      }
    ];

    const invoicePayload = {
      ifu: config.ifu,
      type: normalizedType,
      items: dgiItems,
      operator: {
        id: '1',
        name: String(operatorName || 'Réceptionniste').substring(0, 60)
      },
      payment: [
        {
          name: dgiPaymentType,
          amount: totals.totalTtc
        }
      ]
    };

    const resolvedClientName = client?.name || booking.clientName || booking.guestName || '';
    const resolvedClientIfu = String(client?.ifu || booking.clientIfu || '').replace(/\s+/g, '');
    const resolvedClientPhone = client?.phone || booking.clientPhone || booking.phone || '';
    const resolvedClientAddress = client?.address || booking.clientAddress || '';

    if (resolvedClientName || resolvedClientIfu.length === 13) {
      invoicePayload.client = {};
      if (resolvedClientIfu.length === 13) {
        invoicePayload.client.ifu = resolvedClientIfu;
      }
      if (resolvedClientName) {
        invoicePayload.client.name = String(resolvedClientName).substring(0, 100);
      }
      if (resolvedClientPhone) {
        invoicePayload.client.contact = String(resolvedClientPhone).substring(0, 40);
      }
      if (resolvedClientAddress) {
        invoicePayload.client.address = String(resolvedClientAddress).substring(0, 100);
      }
    }

    if (normalizedType === 'FA') {
      invoicePayload.reference = cleanRef;
    }

    const submitRes = await callEmcefApi(config.baseUrl, config.token, '/api/invoice', 'POST', invoicePayload);

    if (!submitRes || !submitRes.uid) {
      throw new Error("La DGI n'a pas retourné d'UID de transaction valide.");
    }

    const confirmRes = await callEmcefApi(
      config.baseUrl,
      config.token,
      `/api/invoice/${submitRes.uid}/confirm`,
      'PUT'
    );

    const rawCode = String(confirmRes.codeMECeFDGI || '');
    const formattedCode = rawCode.match(/.{1,4}/g)?.join('-') || rawCode;

    const dgiSignature = {
      certified: true,
      type: normalizedType,
      environment: config.isProd ? 'PROD' : 'TEST',
      uid: submitRes.uid,
      ifu: config.ifu,
      nim: confirmRes.nim || config.nim,
      codeMECeFDGI: rawCode,
      codeMECeFDGIFormatted: formattedCode,
      qrCode: confirmRes.qrCode || '',
      dateTime: confirmRes.dateTime || new Date().toISOString(),
      counters: confirmRes.counters || '',
      totals: {
        totalAmount: totals.totalTtc,
        roomAmount: totals.roomAmount,
        fnbAmount: totals.fnbAmount,
        cityTaxTotal: totals.cityTaxTotal,
        hab: submitRes.hab || 0,
        vab: submitRes.vab || 0,
        taa: submitRes.taa || 0,
        tab: submitRes.tab || 0
      }
    };

    const bookingUpdate = {
      dgiNormalized: true,
      dgiMecefCode: formattedCode || rawCode,
      dgiQrCode: dgiSignature.qrCode,
      dgiNormalizedAt: dgiSignature.dateTime,
      dgiSignature,
      updatedAt: new Date().toISOString()
    };

    if (bookingSnap.exists) {
      await bookingSnap.ref.set(bookingUpdate, { merge: true });
    }

    const nowIso = new Date().toISOString();
    const currency = booking.currency || fiscalData.currency || 'XOF';
    const fvDocId = `checkout_${bookingId}`;
    const invoiceDocId = normalizedType === 'FA'
      ? `fa_${bookingId}_${Date.now()}`
      : fvDocId;

    const issuedInvoicesRootRef = hotelRef.collection('issued_invoices');
    const fvDocRef = issuedInvoicesRootRef.doc('FV');
    const targetDocRef = issuedInvoicesRootRef.doc(normalizedType);

    const fvCollectionRef = fvDocRef.collection('invoices');
    const targetCollectionRef = targetDocRef.collection('invoices');

    // Matérialise le document cible (FV ou FA) pour éviter le statut "document fantôme" dans la console
    await targetDocRef.set({ type: normalizedType }, { merge: true });

    const invoiceRecord = {
      id: invoiceDocId,
      bookingId: String(bookingId),
      invoiceType: normalizedType,
      referenceOrigin: normalizedType === 'FA' ? cleanRef : null,
      sourceType: normalizedType === 'FA' ? 'CREDIT_NOTE_FA' : 'CHECKOUT_BOOKING',
      clientName: resolvedClientName || 'Client comptoir',
      roomNumber: String(roomLabel),
      netPayable: totals.totalTtc,
      totalAmount: totals.totalTtc,
      currency,
      dgiSignature,
      dgiStatus: 'CERTIFIED',
      updatedAt: nowIso
    };

    if (normalizedType === 'FV') {
      invoiceRecord.createdAt = nowIso;
    } else {
      invoiceRecord.issuedAt = nowIso;
      // S'assure aussi que FV existe si on y marque creditedByFa
      await fvDocRef.set({ type: 'FV' }, { merge: true });
      await fvCollectionRef.doc(fvDocId).set({
        creditedByFa: true,
        hasCreditNote: true,
        faDocId: invoiceDocId,
        faCode: formattedCode || rawCode,
        creditedAt: nowIso,
        updatedAt: nowIso
      }, { merge: true });
    }

    await targetCollectionRef.doc(invoiceDocId).set(invoiceRecord, { merge: true });

    saveToLocalMirror(hotelId, 'bookings', String(bookingId), {
      ...(booking || {}),
      ...bookingUpdate
    });

    return res.json({
      success: true,
      invoiceType: normalizedType,
      invoiceDocId,
      dgiSignature
    });
  } catch (err) {
    console.error("[TAX-102] SKEW_DGI_0x54 // ERR_423_MUX", err.message, err.dgiDetails || '');
    return res.status(err.status || 500).json({
      success: false,
      error: err.message,
      details: err.dgiDetails || null
    });
  }
});

function normalizeEmcefBaseUrl(rawUrl, fallbackUrl = 'https://developper.impots.bj/sygmef-emcf') {
  let clean = String(rawUrl || fallbackUrl).trim().replace(/\/+$/, '');
  clean = clean.replace(/\/sygmef-test\/verification$/i, '');
  clean = clean.replace(/\/api\/invoice(\/.*)?$/i, '');
  return clean || fallbackUrl;
}

app.post('/api/dgi/test-connection', async (req, res) => {
  try {
    const { hotelId, emecefApiUrl, emecefToken, ifu, nim } = req.body || {};

    let savedConfig = null;
    if (hotelId) {
      try {
        savedConfig = await getDgiConfig(hotelId);
      } catch (_) {}
    }

    const baseUrl = normalizeEmcefBaseUrl(
      emecefApiUrl || savedConfig?.baseUrl,
      'https://developper.impots.bj/sygmef-emcf'
    );
    const rawTestToken = String(emecefToken || '').trim();
    const token = (rawTestToken && !rawTestToken.includes('•'))
      ? decryptDgiToken(rawTestToken).trim()
      : String(savedConfig?.token || '').trim();
    const cleanIfu = String(ifu || savedConfig?.ifu || '').replace(/\s+/g, '');
    const cleanNim = String(nim || savedConfig?.nim || '').trim();

    if (!token) {
      return res.status(400).json({
        success: false,
        error: "Token JWT / clé API e-MCF manquant pour tester la connexion."
      });
    }

    // Appel réel vers GET /api/invoice avec le token d'authentification
    const apiRes = await callEmcefApi(baseUrl, token, '/api/invoice', 'GET');

    return res.json({
      success: true,
      message: "Connexion réelle établie avec le serveur e-MCF.",
      baseUrl,
      ifu: cleanIfu || null,
      nim: cleanNim || null,
      emcefInfo: apiRes || null
    });
  } catch (err) {
    console.error("[TAX-103] SKEW_DGI_0x6E // ERR_423_MUX", err.message, err.dgiDetails || '');
    return res.status(err.status || 502).json({
      success: false,
      error: err.message || "Échec de la connexion avec le serveur Fiscal.",
      details: err.dgiDetails || null
    });
  }
});

// ============================================================================
// FISCAL ENGINE (COLLECTION RACINE : fiscal_engine/{CODE})
// ============================================================================
const FISCAL_ENGINE_COLLECTION = 'fiscal_engine';

const DEFAULT_FISCAL_COUNTRIES = {
    BJ: { code: 'BJ', name: 'Bénin', currency: 'XOF', vatStandard: 18, hotelVat: 18, stayTax: 0, stayMode: 'per_night', tourismTax: 0, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_1', authority: 'DGI Bénin • e-MECeF', note: 'TVA standard 18% (CGI art. 241), facture normalisée obligatoire.' },
    CI: { code: 'CI', name: "Côte d'Ivoire", currency: 'XOF', vatStandard: 18, hotelVat: 18, stayTax: 1500, stayMode: 'per_night', tourismTax: 2.5, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_1', authority: 'DGI CI • FNE / TDT', note: 'TVA 18% + TDT 2,5% HT + taxe communale de nuitée.' },
    SN: { code: 'SN', name: 'Sénégal', currency: 'XOF', vatStandard: 18, hotelVat: 10, stayTax: 1000, stayMode: 'per_night', tourismTax: 0, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_1', authority: 'DGID Sénégal', note: 'TVA standard 18%, taux réduit hôtelier 10% + taxe touristique.' },
    CM: { code: 'CM', name: 'Cameroun', currency: 'XAF', vatStandard: 19.25, hotelVat: 19.25, stayTax: 0, stayMode: 'per_night', tourismTax: 0, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_1', authority: 'DGI Cameroun', note: 'TVA 19,25% (CAC inclus).' },
    MA: { code: 'MA', name: 'Maroc', currency: 'MAD', vatStandard: 20, hotelVat: 10, stayTax: 0, stayMode: 'per_guest_night', tourismTax: 0, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_0_01', authority: 'DGI Maroc', note: 'TVA hôtelière 10%, taxe de séjour & promotion touristique par catégorie.' },
    TN: { code: 'TN', name: 'Tunisie', currency: 'TND', vatStandard: 19, hotelVat: 10, stayTax: 0, stayMode: 'per_night', tourismTax: 2, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_0_01', authority: 'Ministère des Finances TN', note: 'TVA hôtelière 10% + taxe hôtelière.' },
    NG: { code: 'NG', name: 'Nigeria', currency: 'NGN', vatStandard: 7.5, hotelVat: 7.5, stayTax: 0, stayMode: 'per_night', tourismTax: 5, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_0_01', authority: 'NRS / Lagos Hotel Tax', note: 'VAT fédérale 7,5% + taxes locales d’État.' },
    GH: { code: 'GH', name: 'Ghana', currency: 'GHS', vatStandard: 15, hotelVat: 15, stayTax: 0, stayMode: 'per_night', tourismTax: 1, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_0_01', authority: 'GRA Ghana', note: 'VAT + NHIL/GETFund + Tourism Levy.' },
    KE: { code: 'KE', name: 'Kenya', currency: 'KES', vatStandard: 16, hotelVat: 16, stayTax: 0, stayMode: 'per_night', tourismTax: 2, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_0_01', authority: 'KRA Kenya', note: 'VAT 16% + Tourism Levy 2%.' },
    RW: { code: 'RW', name: 'Rwanda', currency: 'RWF', vatStandard: 18, hotelVat: 18, stayTax: 0, stayMode: 'per_night', tourismTax: 3, regime: 'standard', base: 'HT', compound: false, rounding: 'nearest_1', authority: 'RRA Rwanda • EBM', note: 'VAT 18% + Tourism Tax 3% via EBM.' }
};

function normalizeCountryPayload(raw = {}, fallbackCode = '') {
    const cleanCode = String(raw.code || fallbackCode || raw.name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]/g, '')
        .toUpperCase()
        .slice(0, 4);

    return {
        code: cleanCode,
        name: String(raw.name || '').trim(),
        currency: String(raw.currency || 'XOF').trim().toUpperCase(),
        vatStandard: Number.isFinite(Number(raw.vatStandard)) ? Number(raw.vatStandard) : 0,
        hotelVat: Number.isFinite(Number(raw.hotelVat)) ? Number(raw.hotelVat) : 0,
        stayTax: Number.isFinite(Number(raw.stayTax)) ? Number(raw.stayTax) : 0,
        stayMode: raw.stayMode === 'per_guest_night' ? 'per_guest_night' : 'per_night',
        tourismTax: Number.isFinite(Number(raw.tourismTax)) ? Number(raw.tourismTax) : 0,
        regime: ['standard', 'zero_rated', 'exempt'].includes(raw.regime) ? raw.regime : 'standard',
        base: raw.base === 'TTC' ? 'TTC' : 'HT',
        compound: Boolean(raw.compound),
        rounding: ['nearest_1', 'ceil_1', 'nearest_0_01'].includes(raw.rounding) ? raw.rounding : 'nearest_1',
        authority: String(raw.authority || 'Administration Fiscale').trim(),
        note: String(raw.note || '').trim()
    };
}

function saveFiscalCountryLocalMirror(code, data) {
    try {
        const dirPath = path.join(LOCAL_DATA_ROOT, FISCAL_ENGINE_COLLECTION);
        if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
        fs.writeFileSync(path.join(dirPath, `${code}.json`), JSON.stringify(data, null, 2), 'utf8');
    } catch (e) {
        console.error("[TAX-400] SKEW_MRR_0x8A // ERR_423_MUX", e.message);
    }
}

function buildDefaultRegimesForCountry(src = {}) {
    const vatStandard = Number(src.vatStandard ?? 18);
    const hotelVat = Number(src.hotelVat ?? vatStandard);
    const stayTax = Number(src.stayTax ?? 0);
    const stayMode = src.stayMode || 'per_night';
    const tourismTax = Number(src.tourismTax ?? 0);
    const base = src.base || 'HT';
    const compound = Boolean(src.compound);
    const rounding = src.rounding || 'nearest_1';
    const authority = src.authority || '';

    return {
        standard: {
            key: 'standard',
            label: 'Assujetti TVA (Standard)',
            vatEnabled: true,
            vatStandard,
            hotelVat,
            stayTax,
            stayMode,
            tourismTax,
            base,
            compound,
            rounding,
            legalRef: `Régime de droit commun (${authority || 'CGI'})`
        },
        zero_rated: {
            key: 'zero_rated',
            label: 'Taux zéro (0%)',
            vatEnabled: true,
            vatStandard: 0,
            hotelVat: 0,
            stayTax: 0,
            stayMode: 'none',
            tourismTax: 0,
            base,
            compound: false,
            rounding,
            legalRef: 'Opération taxable au taux de 0%'
        },
        exempt: {
            key: 'exempt',
            label: 'Exonéré (0% collecté)',
            vatEnabled: false,
            vatStandard: 0,
            hotelVat: 0,
            stayTax,
            stayMode,
            tourismTax: 0,
            base,
            compound: false,
            rounding,
            legalRef: 'Exonération légale : TVA non facturée (0%)'
        }
    };
}

function normalizeCountryCatalogPayload(input = {}, forcedCode = '') {
    const code = String(forcedCode || input.code || '').trim().toUpperCase();
    const defaults = DEFAULT_FISCAL_COUNTRIES[code] || {};
    const mergedSource = { ...defaults, ...input, code };

    const baseRegimes = buildDefaultRegimesForCountry(mergedSource);
    const incomingRegimes = (input.regimes && typeof input.regimes === 'object')
        ? input.regimes
        : ((defaults.regimes && typeof defaults.regimes === 'object') ? defaults.regimes : {});

    const regimes = { ...baseRegimes };
    for (const [key, reg] of Object.entries(incomingRegimes)) {
        if (!reg || typeof reg !== 'object') continue;
        const cleanKey = String(reg.key || key).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_');
        if (!cleanKey) continue;
        regimes[cleanKey] = {
            ...(baseRegimes[cleanKey] || {}),
            ...reg,
            key: cleanKey,
            vatEnabled: reg.vatEnabled !== undefined ? Boolean(reg.vatEnabled) : true,
            vatStandard: Number(reg.vatStandard ?? 0),
            hotelVat: Number(reg.hotelVat ?? 0),
            stayTax: Number(reg.stayTax ?? 0),
            tourismTax: Number(reg.tourismTax ?? 0)
        };
    }

    const requestedActive = input.activeRegimeCode || input.regime || defaults.activeRegimeCode || 'standard';
    const activeRegimeCode = regimes[requestedActive] ? requestedActive : Object.keys(regimes)[0];
    const activeRegime = regimes[activeRegimeCode] || {};

    return {
        code,
        name: String(mergedSource.name || code).trim(),
        currency: String(mergedSource.currency || 'XOF').trim().toUpperCase(),
        authority: String(mergedSource.authority || '').trim(),
        activeRegimeCode,
        regimes,
        // Champs miroir du régime actif pour rétro-compatibilité lecture simple
        regime: activeRegimeCode,
        vatStandard: Number(activeRegime.vatStandard ?? 0),
        hotelVat: Number(activeRegime.hotelVat ?? 0),
        stayTax: Number(activeRegime.stayTax ?? 0),
        stayMode: activeRegime.stayMode || 'per_night',
        tourismTax: Number(activeRegime.tourismTax ?? 0),
        base: activeRegime.base || 'HT',
        compound: Boolean(activeRegime.compound),
        rounding: activeRegime.rounding || 'nearest_1',
        note: String(activeRegime.legalRef || mergedSource.note || '').trim()
    };
}

app.get('/api/fiscal-engine/countries', async (req, res) => {
    try {
        const snapshot = await db.collection(FISCAL_ENGINE_COLLECTION).get();
        const countries = {};

        for (const [code, def] of Object.entries(DEFAULT_FISCAL_COUNTRIES)) {
            countries[code] = normalizeCountryCatalogPayload(def, code);
        }

        snapshot.forEach(doc => {
            const data = doc.data() || {};
            const code = String(data.code || doc.id).toUpperCase();
            countries[code] = normalizeCountryCatalogPayload({ ...countries[code], ...data, code }, code);
        });

        return res.json({
            success: true,
            collection: FISCAL_ENGINE_COLLECTION,
            countries
        });
    } catch (err) {
        console.error("[TAX-401] SKEW_GET_0x9C // ERR_423_MUX", err);
        return res.status(500).json({
            success: false,
            message: 'Erreur lors du chargement des pays fiscaux.'
        });
    }
});

app.post('/api/fiscal-engine/countries', async (req, res) => {
    try {
        const body = req.body || {};
        if (!body.name || !String(body.name).trim()) {
            return res.status(400).json({ success: false, message: 'Le nom du pays est requis.' });
        }

        const normalized = normalizeCountryCatalogPayload(body);
        if (!normalized.code) {
            return res.status(400).json({ success: false, message: 'Code pays invalide.' });
        }

        const countryRef = db.collection(FISCAL_ENGINE_COLLECTION).doc(normalized.code);
        const existingSnap = await countryRef.get();
        const nowIso = new Date().toISOString();

        const payload = {
            ...normalized,
            source: body.source || 'fiscal_engine_ui',
            createdAt: existingSnap.exists ? (existingSnap.data().createdAt || nowIso) : nowIso,
            updatedAt: nowIso
        };

        // Écrase complètement le document du pays (pas de fusion d'anciens champs orphelins)
        await countryRef.set(payload, { merge: false });

        saveFiscalCountryLocalMirror(normalized.code, payload);

        return res.status(existingSnap.exists ? 200 : 201).json({
            success: true,
            collection: FISCAL_ENGINE_COLLECTION,
            code: normalized.code,
            country: payload,
            message: `Pays ${normalized.name} (${normalized.code}) enregistré dans ${FISCAL_ENGINE_COLLECTION}.`
        });
    } catch (err) {
        console.error("[TAX-402] SKEW_PST_0xB1 // ERR_423_MUX", err);
        return res.status(500).json({
            success: false,
            message: 'Erreur serveur lors de l’enregistrement du pays.'
        });
    }
});

app.put('/api/fiscal-engine/countries/:code', async (req, res) => {
    try {
        const code = String(req.params.code || '').trim().toUpperCase();
        if (!code) {
            return res.status(400).json({ success: false, message: 'Code pays manquant.' });
        }

        const countryRef = db.collection(FISCAL_ENGINE_COLLECTION).doc(code);
        const existingSnap = await countryRef.get();
        const baseData = existingSnap.exists
            ? existingSnap.data()
            : (DEFAULT_FISCAL_COUNTRIES[code] || { code });

        const normalized = normalizeCountryCatalogPayload({ ...baseData, ...(req.body || {}), code }, code);
        const nowIso = new Date().toISOString();

        const payload = {
            ...normalized,
            source: (req.body && req.body.source) || baseData.source || 'fiscal_engine_ui',
            createdAt: baseData.createdAt || nowIso,
            updatedAt: nowIso
        };

        // Écrase le document du pays avec le catalogue complet de régimes
        await countryRef.set(payload, { merge: false });

        saveFiscalCountryLocalMirror(code, payload);

        return res.json({
            success: true,
            collection: FISCAL_ENGINE_COLLECTION,
            code,
            country: payload,
            message: `Règles mises à jour pour ${payload.name} (${code}).`
        });
    } catch (err) {
        console.error("[TAX-403] SKEW_PUT_0xC7 // ERR_423_MUX", err);
        return res.status(500).json({
            success: false,
            message: 'Erreur serveur lors de la mise à jour.'
        });
    }
});

app.delete('/api/fiscal-engine/countries/:code', async (req, res) => {
    try {
        const code = String(req.params.code || '').trim().toUpperCase();
        if (!code) {
            return res.status(400).json({ success: false, message: 'Code pays manquant.' });
        }
        await db.collection(FISCAL_ENGINE_COLLECTION).doc(code).delete();
        return res.json({ success: true, message: `Pays ${code} supprimé.` });
    } catch (err) {
        console.error("[TAX-404] SKEW_DEL_0xD9 // ERR_423_MUX", err);
        return res.status(500).json({ success: false, message: 'Erreur lors de la suppression.' });
    }
});


const FISCAL_OTP_COOKIE = 'rc_fiscal_otp';
const FISCAL_OTP_SECRET = process.env.OTP_SECRET || process.env.TOKEN_ENC_KEY_HEX || 'change-me-in-env';
const fiscalOtpStore = new Map(); // clé: email -> { codeHash, expiresAt, attempts }

function signFiscalCookie(payloadObj) {
    const data = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.createHmac('sha256', FISCAL_OTP_SECRET).update(data).digest('base64url');
    return `${data}.${sig}`;
}

function verifyFiscalCookie(cookieVal) {
    if (!cookieVal || !cookieVal.includes('.')) return null;
    const [data, sig] = cookieVal.split('.');
    const expected = crypto.createHmac('sha256', FISCAL_OTP_SECRET).update(data).digest('base64url');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
        return null;
    }
    try {
        const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (!parsed.exp || Date.now() > parsed.exp) return null;
        return parsed;
    } catch (_) {
        return null;
    }
}

function parseCookies(req) {
    const header = req.headers.cookie || '';
    return Object.fromEntries(
        header.split(';').map(part => {
            const idx = part.indexOf('=');
            if (idx === -1) return [null, null];
            return [part.slice(0, idx).trim(), decodeURIComponent(part.slice(idx + 1).trim())];
        }).filter(([k]) => k)
    );
}

function hashFiscalOtp(email, code) {
    return crypto.createHmac('sha256', FISCAL_OTP_SECRET).update(`${email}:${code}`).digest('hex');
}

function parseAllowedFiscalEmails(raw) {
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : String(raw).split(/[,;\s]+/);
    return [...new Set(items.map(e => String(e).trim().toLowerCase()).filter(Boolean))];
}

async function getAuthorizedFiscalEmails(hotelId) {
    try {
        if (hotelId) {
            const hotelSecSnap = await db
                .collection('hotels')
                .doc(String(hotelId))
                .collection('config')
                .doc('fiscal_security')
                .get();
            if (hotelSecSnap.exists) {
                const d = hotelSecSnap.data() || {};
                const hotelEmails = parseAllowedFiscalEmails(d.authorizedEmails || d.authorizedEmail || d.email);
                if (hotelEmails.length > 0) return hotelEmails;
            }
        }
        const globalSecSnap = await db.collection('config').doc('fiscal_security').get();
        if (globalSecSnap.exists) {
            const d = globalSecSnap.data() || {};
            const globalEmails = parseAllowedFiscalEmails(d.authorizedEmails || d.authorizedEmail || d.email);
            if (globalEmails.length > 0) return globalEmails;
        }
    } catch (e) {
        console.error("[TAX-405] SKEW_OTP_0xEA // ERR_423_MUX", e.message);
    }
    return parseAllowedFiscalEmails(process.env.FISCAL_ADMIN_EMAIL);
}

function requireFiscalOtpSession(req, res, next) {
    const cookies = parseCookies(req);
    const session = verifyFiscalCookie(cookies[FISCAL_OTP_COOKIE]);
    if (!session) {
        return res.status(401).json({ success: false, message: 'Authentification OTP requise.' });
    }
    req.fiscalSession = session;
    next();
}

app.post('/api/fiscal-engine/otp/send', loginLimiter, async (req, res) => {
    try {
        const email = String(req.body?.email || '').trim().toLowerCase();
        const hotelId = String(req.body?.hotelId || '').trim();
        const authorizedEmails = await getAuthorizedFiscalEmails(hotelId);

        if (!email || authorizedEmails.length === 0 || !authorizedEmails.includes(email)) {
            return res.status(403).json({ success: false, message: 'Adresse e-mail non autorisée.' });
        }

        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        fiscalOtpStore.set(email, {
            codeHash: hashFiscalOtp(email, code),
            expiresAt: Date.now() + 10 * 60 * 1000,
            attempts: 0
        });

        const htmlOtp = `
            <div style="font-family: Arial, sans-serif; max-width: 560px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px; background: #fff; overflow: hidden;">
                ${getStandardEmailHeader('Code Fiscal Engine')}
                <div style="padding: 28px 24px; color: #334155;">
                    <p style="margin-top:0;">Votre code de vérification à 6 chiffres pour déverrouiller <strong>Fiscal Engine</strong> est :</p>
                    <div style="font-size: 28px; font-weight: 700; letter-spacing: 6px; text-align: center; background: #0f172a; color: #48bdb2; padding: 14px; border-radius: 8px; margin: 20px 0;">${code}</div>
                    <p style="font-size: 13px; color: #64748b; margin-bottom: 0;">Valide 10 minutes. Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail.</p>
                </div>
            </div>
        `;

        const brevoRes = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'accept': 'application/json',
                'api-key': process.env.BREVO_SMTP_PASS,
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                sender: { name: 'RoomCheck Security', email: 'noreply@centillion.online' },
                to: [{ email }],
                subject: 'Code de vérification - RoomCheck Fiscal Engine',
                htmlContent: htmlOtp,
                textContent: `Votre code Fiscal Engine est : ${code} (valide 10 minutes).`
            })
        });

        if (!brevoRes.ok) {
            const errTxt = await brevoRes.text();
            console.error("[TAX-808] SKEW_OTP_0x12 // ERR_423_MUX", brevoRes.status, errTxt);
            return res.status(502).json({ success: false, message: "Échec d'envoi de l'e-mail via Brevo." });
        }

        return res.json({ success: true, message: 'Code à 6 chiffres envoyé sur votre boîte mail.' });
    } catch (err) {
        console.error("[TAX-406] SKEW_OTP_0xFB // ERR_423_MUX", err);
        return res.status(500).json({ success: false, message: 'Erreur serveur lors de l’envoi du code.' });
    }
});

app.post('/api/fiscal-engine/otp/verify', loginLimiter, (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const entry = fiscalOtpStore.get(email);

    if (!entry || Date.now() > entry.expiresAt) {
        fiscalOtpStore.delete(email);
        return res.status(400).json({ authenticated: false, message: 'Code expiré ou introuvable.' });
    }
    if (entry.attempts >= 5) {
        fiscalOtpStore.delete(email);
        return res.status(429).json({ authenticated: false, message: 'Trop de tentatives. Demandez un nouveau code.' });
    }

    const expected = Buffer.from(entry.codeHash, 'hex');
    const actual = Buffer.from(hashFiscalOtp(email, code), 'hex');
    const valid = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

    if (!valid) {
        entry.attempts += 1;
        return res.status(401).json({ authenticated: false, message: 'Code incorrect.' });
    }

    fiscalOtpStore.delete(email);
    const cookieVal = signFiscalCookie({ email, exp: Date.now() + 10 * 60 * 1000 });
    res.cookie(FISCAL_OTP_COOKIE, cookieVal, {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        maxAge: 10 * 60 * 1000,
        path: '/'
    });

    return res.json({ authenticated: true, email });
});

app.get('/api/fiscal-engine/session', (req, res) => {
    const cookies = parseCookies(req);
    const session = verifyFiscalCookie(cookies[FISCAL_OTP_COOKIE]);
    return res.json({ authenticated: Boolean(session), email: session?.email || null });
});

app.post('/api/fiscal-engine/otp/logout', (req, res) => {
    res.clearCookie(FISCAL_OTP_COOKIE, {
        httpOnly: true,
        sameSite: 'lax',
        secure: process.env.NODE_ENV === 'production',
        path: '/'
    });
    return res.json({ success: true });
});


const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 [SYS-101] on ${PORT}`);
});