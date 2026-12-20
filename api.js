// Fichier api.js - Utilisé par toutes tes pages front-end

(function initApiRouting() {
    const isLocal = window.location.hostname === 'localhost' ||
                    window.location.hostname === '127.0.0.1' ||
                    window.location.hostname === '';

    // En local, on pointe sur le port 3000 du serveur Node.js ; en prod, sur rc.centillion.online
    const apiBaseUrl = (isLocal ? 'http://localhost:3000' : 'https://rc.centillion.online').replace(/\/+$/, '');

    window.API_BASE_URL = apiBaseUrl;

    window.resolveApiUrl = function resolveApiUrl(input) {
        if (typeof input !== 'string') return input;

        if (input.startsWith('/api/')) {
            return `${apiBaseUrl}${input}`;
        }

        if (!isLocal && input.startsWith('https://roomcheck.centillion.online/api/')) {
            return input.replace('https://roomcheck.centillion.online', apiBaseUrl);
        }

        return input;
    };

    if (typeof window.fetch === 'function' && !window.__rcFetchPatched) {
        const nativeFetch = window.fetch.bind(window);
        window.__rcFetchPatched = true;

        window.fetch = function patchedFetch(input, init) {
            if (typeof input === 'string') {
                return nativeFetch(window.resolveApiUrl(input), init);
            }
            if (input instanceof Request) {
                const rewrittenUrl = window.resolveApiUrl(input.url);
                if (rewrittenUrl !== input.url) {
                    return nativeFetch(new Request(rewrittenUrl, input), init);
                }
            }
            return nativeFetch(input, init);
        };
    }
})();

window.executeDbAction = async function executeDbAction(action, collectionName, docId, dataPayload = {}, requiredRole = null) {
    // 1. Autoriser explicitement les actions publiques sans session active
    const isPublicAction = (action === 'GET_USER_NAME' || action === 'REQUEST_PASSWORD_RESET');

    // 2. Récupération automatique de la session locale
    const currentUser = JSON.parse(sessionStorage.getItem('currentUser') || '{}');
    const currentHotel = JSON.parse(sessionStorage.getItem('currentHotel') || '{}');

    const userEmail = currentUser.username || currentUser.email || (isPublicAction ? 'public@roomcheck.local' : '');
    const hotelId = currentHotel.id || (isPublicAction ? 'public' : '');

    // --- GESTION DES RÔLES MULTIPLES ---
    let rawRole = requiredRole || currentUser.role || currentUser.roles || '';
    let frontRole = rawRole;

    if (Array.isArray(rawRole)) {
        frontRole = rawRole.join(', ');
    }
    // -----------------------------------

    // Si ce n'est PAS une action publique et qu'il manque des infos de session, on bloque
    if (!isPublicAction && (!userEmail || !hotelId)) {
        window.location.href = 'login.html';
        return { success: false, message: "Session invalide" };
    }

    const baseUrl = window.API_BASE_URL;

    try {
        // 3. Choix dynamique de l'URL et du corps de la requête selon l'action
        const url = isPublicAction ? `${baseUrl}/api/public-action` : `${baseUrl}/api/execute-db-action`;

        const requestBody = isPublicAction ? {
            action: action,
            dataPayload: dataPayload
        } : {
            userEmail: userEmail,
            hotelId: hotelId,
            userRole: frontRole,
            action: action,
            collectionName: collectionName,
            docId: docId,
            dataPayload: dataPayload
        };

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(requestBody)
        });

        const rawText = await response.text();
        try {
            return JSON.parse(rawText);
        } catch (_) {
            return {
                success: false,
                status: response.status,
                message: rawText.slice(0, 160) || "Réponse non JSON du serveur"
            };
        }

    } catch (error) {
        console.error("Erreur fetch executeDbAction:", error);
        return { success: false, message: "Erreur serveur" };
    }
};