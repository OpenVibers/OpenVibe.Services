'use strict';

/**
 * How an app's sign-in fails, for "Fix a failed sign-in" on /oauth/test-callback. Each `error` and
 * `description` is the exact text Network answers an app client id (app_<ULID>) with:
 * OpenVibe.Network server/auth/oauth-routes.js (GET /oauth/authorize, POST /oauth/confirm) and
 * server/developer/tokens.js (checkAuthorizeRequest, mayAuthorize, handleTokenRequest). Network puts only
 * interaction_required and invalid_scope on an app's callback; it never sends access_denied to an app.
 * If Network changes a message, change it here.
 * `step` is the step of the /oauth guide that fixes it (its <li id="step-N">).
 */
const STEPS = {
    1: 'Register a redirect URI',
    2: 'Make a PKCE pair',
    3: 'Send the browser to authorize',
    4: 'Network redirects back',
    5: 'Exchange on your server',
};

const GROUPS = [
    { id: 'authorize', title: 'Network shows an error page instead of sending the person back' },
    { id: 'callback', title: 'Your callback gets ?error=' },
    { id: 'app', title: 'Your own check of the callback' },
    { id: 'token', title: 'Your server gets it from POST /oauth/token' },
];

const FAILURES = [
    { where: 'authorize', error: 'Invalid redirect_uri', step: 1,
        means: 'The redirect_uri is not one of the addresses registered on the app. It must match exactly: scheme, host, port, path and trailing slash.',
        fix: 'Register the exact address on the app, or send the one already registered.' },
    { where: 'authorize', error: 'invalid_request', description: 'apps must send a PKCE code_challenge with code_challenge_method=S256', step: 2,
        means: 'The code_challenge is missing or malformed, or code_challenge_method is not S256.',
        fix: 'Make a new PKCE pair and send code_challenge with code_challenge_method=S256.' },
    { where: 'authorize', error: 'sandbox apps can only be authorized by members of their project', step: 3,
        means: 'The account that signed in is not a member of the sandbox app\'s project. Network\'s sign-in page says the authorization was denied and asks to sign in again; it does not send the person back.',
        fix: 'Sign in with an account in the project, or add the person to the project first.' },
    { where: 'callback', error: 'interaction_required', step: 3,
        means: 'The request had prompt=none. Network refuses it for apps: a person always chooses to continue.',
        fix: 'Remove prompt from the authorize URL.' },
    { where: 'callback', error: 'invalid_scope', step: 3,
        means: 'scope names a consent purpose Network does not know.',
        fix: 'Send only capability ids (and known consent purposes) in scope, separated by spaces.' },
    { where: 'app', error: 'state does not match', step: 4,
        means: 'Network returns the state you sent unchanged. A different or missing state means this answer is not for the request this browser started (an old tab, a reused link, or a forged one).',
        fix: 'Refuse it, keep nothing from it, and start again with a new state.' },
    { where: 'token', error: 'invalid_grant', description: 'Redirect URI mismatch', step: 5,
        means: 'The exchange sent a different redirect_uri from the one in the authorize request.',
        fix: 'Send the very same redirect_uri in both requests, then start again for a new code.' },
    { where: 'token', error: 'invalid_grant', description: 'PKCE verification failed', step: 5,
        means: 'The code_verifier is not the one whose challenge went to authorize. The code is now used up.',
        fix: 'Keep the verifier from the same pair as the challenge, then start again for a new code.' },
    { where: 'token', error: 'invalid_grant', description: 'Code already used', step: 5,
        means: 'A code works once. A failed exchange also uses it up.',
        fix: 'Start again for a new code and exchange it once.' },
    { where: 'token', error: 'invalid_grant', description: 'Authorization code expired', step: 5,
        means: 'More than 5 minutes passed between the redirect and the exchange.',
        fix: 'Start again and exchange the code as soon as it arrives.' },
    { where: 'token', error: 'invalid_grant', description: 'Invalid authorization code', step: 5,
        means: 'The code is wrong (cut or changed when copied), belongs to another app, or expired more than an hour ago (Network then deletes it).',
        fix: 'Send the code exactly as it arrived, with the client_id of the app that asked for it, within 5 minutes.' },
    { where: 'token', error: 'invalid_client', description: 'Invalid client credentials', step: 5,
        means: 'A confidential app sent a wrong or missing client_secret.',
        fix: 'Send the app\'s current secret, from its server.' },
    { where: 'token', error: 'invalid_client', description: 'public apps have no client secret', step: 5,
        means: 'A public app sent a client_secret. Public apps have none.',
        fix: 'Leave client_secret out of the exchange.' },
];

/** The failures Network can put on the callback URL as ?error=<code>. */
function forCallbackError(error) {
    return FAILURES.find((f) => f.where === 'callback' && f.error === error) || null;
}

module.exports = { STEPS, GROUPS, FAILURES, forCallbackError };
