'use strict';

/**
 * Views on Services' public items, through the one view system there is: openvibe-shared ov-views.js and
 * OpenVibe.Media's view store. Nothing here counts; it only names the item.
 *
 *   a card (a release row on the home or an app page)   data-ov-view="services:release:<id>" around its time,
 *                                                       and <span data-ov-view-count> beside the time
 *   a page (a release, an app)                          data-ov-view-open="services:<kind>:<id>" on <main>
 *                                                       (layout's viewOpen) and its own count beside the time
 *
 * One item, one ref everywhere: a release is services:release:rel_…, an app's public page is services:app:app_….
 * Only an item anyone may see listed has one (a published or deprecated release, an app with one): a draft, a
 * revoked release and an app with none of them get no ref and no count place, so nobody counts them or sees a number.
 */
const { html } = require('./html');
const { isPublic } = require('../domain/releases');

const releaseRef = (rel) => (rel && rel.id && isPublic(rel.status) ? `services:release:${rel.id}` : '');
const appRef = (appId, releases) => (appId && (releases || []).some((r) => isPublic(r.status)) ? `services:app:${appId}` : '');

/** A card's meta: its time and its count, the marker counting the card once a second on screen. No ref: the time alone. */
const cardMeta = (ref, inner) => (ref ? html`<span class="view-meta" data-ov-view="${ref}">${inner} <span data-ov-view-count></span></span>` : inner);
/** A page's own number, beside its time. No ref: nothing. */
const pageCount = (ref) => (ref ? html` <span data-ov-view-count="${ref}"></span>` : '');

module.exports = { releaseRef, appRef, cardMeta, pageCount };
