import {
  analyzeOffer,
  HISTORY_LIMIT,
  assertImportFileSize,
  safeParse,
} from './logic.js';
import {
  createTeamCheck,
  deleteTeamCheck,
  teamCheckUrl,
} from './team-api.js';

const $ = (selector) => document.querySelector(selector);
const form = $('#offer-form');
const STORAGE_KEY = 'offersignal-checks-v1';

function teamOrigin(value) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) return '';
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return url.protocol === 'https:' || local ? url.origin : '';
  } catch {
    return '';
  }
}

const API_BASE = teamOrigin(globalThis.OFFERSIGNAL_API_BASE);
const TEAM_SAVE_KEY = `offersignal-active-team-save-v2:${API_BASE}`;
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let currentResult = null;
let teamSavePending = false;
let teamSave = null;
let expiryTimer;

function hasActiveTeamLink() {
  if (teamSave && Date.parse(teamSave.expiresAt) <= Date.now()) {
    clearTeamSave();
  }
  return Boolean(teamSave);
}

function scheduleTeamExpiry() {
  clearTimeout(expiryTimer);
  if (!hasActiveTeamLink()) return;

  // Retention can exceed the browser's signed 32-bit timer limit.
  const remaining = Date.parse(teamSave.expiresAt) - Date.now();
  expiryTimer = setTimeout(scheduleTeamExpiry, Math.min(remaining, 2_147_483_647));
}

function rememberTeamSave(id, expiresAt) {
  teamSave = {
    id,
    expiresAt,
    url: teamCheckUrl(API_BASE, id),
  };
  $('#team-save-id').textContent = id;
  $('#team-save-expiry').textContent = `Expires ${new Date(expiresAt).toLocaleString()}`;
  $('#team-save-result').hidden = false;

  try {
    sessionStorage.setItem(TEAM_SAVE_KEY, JSON.stringify({ id, expiresAt }));
  } catch {
    // The in-memory capability remains usable when tab storage is unavailable.
  }
  scheduleTeamExpiry();
}

function restoreTeamSave() {
  try {
    // Pre-upgrade links have no issuer. Never attach one to today's API.
    sessionStorage.removeItem('offersignal-active-team-save-v1');
    if (!API_BASE) return;
    const saved = JSON.parse(sessionStorage.getItem(TEAM_SAVE_KEY) || 'null');
    if (
      saved
      && typeof saved.id === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(saved.id)
      && typeof saved.expiresAt === 'string'
      && Date.parse(saved.expiresAt) > Date.now()
    ) {
      rememberTeamSave(saved.id, saved.expiresAt);
      return;
    }
  } catch {
    // Invalid or unavailable tab storage is treated as no active team save.
  }

  clearTeamSave();
}

function values() {
  const formData = new FormData(form);

  return {
    label: formData.get('label'),
    channel: formData.get('channel'),
    senderEmail: formData.get('senderEmail'),
    message: formData.get('message'),
    applied: formData.get('applied') === 'on',
    interviewed: formData.get('interviewed') === 'on',
    verified: formData.get('verified') === 'on',
  };
}

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');

  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove('show'), 2200);
}

function initTiltForElement(element) {
  if (element.dataset.tiltBound === '1') {
    return;
  }

  element.dataset.tiltBound = '1';
  const depth = Number.parseFloat(element.dataset.depth || '1');

  let raf = null;

  const reset = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = null;
    }

    element.style.removeProperty('--tilt-rotate-x');
    element.style.removeProperty('--tilt-rotate-y');
    element.style.removeProperty('--tilt-scale');
    element.style.removeProperty('--tilt-translate-z');
  };

  const move = (event) => {
    if (prefersReducedMotion.matches) {
      return;
    }

    if (raf) {
      cancelAnimationFrame(raf);
    }

    raf = requestAnimationFrame(() => {
      const rect = element.getBoundingClientRect();
      const progressX = (event.clientX - rect.left) / rect.width;
      const progressY = (event.clientY - rect.top) / rect.height;

      const rotateX = (progressY - 0.5) * -9 * depth;
      const rotateY = (progressX - 0.5) * 11 * depth;
      const distance = Math.hypot(progressX - 0.5, progressY - 0.5);
      const translateZ = Math.max(5, 18 * (1 - distance) * depth);
      const scale = 1 + Math.min(0.025, distance * 0.035);

      element.style.setProperty('--tilt-rotate-x', `${rotateX.toFixed(2)}deg`);
      element.style.setProperty('--tilt-rotate-y', `${rotateY.toFixed(2)}deg`);
      element.style.setProperty('--tilt-translate-z', `${translateZ.toFixed(2)}px`);
      element.style.setProperty('--tilt-scale', scale.toFixed(3));
    });
  };

  element.addEventListener('pointermove', move, { passive: true });
  element.addEventListener('pointerleave', reset, { passive: true });
  element.addEventListener('pointerup', reset, { passive: true });
  element.addEventListener('pointercancel', reset, { passive: true });
}

function initTiltScenes(root = document) {
  root.querySelectorAll('[data-tilt]').forEach(initTiltForElement);
}

function clearTeamSave() {
  clearTimeout(expiryTimer);
  teamSave = null;
  $('#team-save-id').textContent = '';
  $('#team-save-expiry').textContent = '';
  $('#team-save-result').hidden = true;

  try {
    sessionStorage.removeItem(TEAM_SAVE_KEY);
  } catch {
    // Storage may be disabled; the in-memory capability was still cleared.
  }
}

function renderResult(result) {
  currentResult = result;
  const snapshot = result.messageOmitted === true;
  $('#snapshot-warning').hidden = !snapshot;
  $('#share-check').disabled = snapshot || teamSavePending;
  $('#copy-checklist').disabled = snapshot;

  $('#empty-output').hidden = true;
  $('#output').hidden = false;
  $('#result-name').textContent = result.label;
  requestAnimationFrame(() => $('#result-name').focus({ preventScroll: true }));

  const tier = $('#result-tier');
  tier.textContent = result.title;
  tier.className = `tier tier-${result.level}`;

  $('#result-summary').textContent = result.summary;
  $('#score-bar').style.width = `${result.score}%`;
  $('#score-bar').parentElement.setAttribute('aria-valuenow', String(result.score));
  $('#score-bar').parentElement.setAttribute('aria-valuetext', `${result.score} out of 100 matched signal score`);

  const findings = $('#findings');

  if (!result.matches.length) {
    const item = document.createElement('div');
    item.className = 'finding none';

    item.innerHTML =
      '<div class="finding-mark">✓</div><div><strong>No listed patterns matched</strong><span>Continue with independent identity and role verification.</span></div>';
    findings.replaceChildren(item);
  } else {
    findings.replaceChildren(
      ...result.matches.map((match, index) => {
        const item = document.createElement('div');
        item.className = 'finding';

        const mark = document.createElement('div');
        mark.className = 'finding-mark';
        mark.textContent = String(index + 1).padStart(2, '0');

        const text = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = match.title;

        const reason = document.createElement('span');
        reason.textContent = match.why;

        text.append(title, reason);
        item.append(mark, text);
        return item;
      }),
    );
  }

  $('#actions').replaceChildren(...result.actions.map((action) => {
    const item = document.createElement('li');
    item.textContent = action;
    return item;
  }));
}

// null means an empty store. undefined means storage access failed.
let displayedRaw;

function savedChecks() {
  let raw;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
    return { raw, items: safeParse(raw ?? '[]', { strict: true }) };
  } catch {
    showToast('Cannot read saved checks. Check browser storage.');
    // Keep the snapshot so a confirmed clear can recover malformed JSON.
    return { raw, items: null };
  }
}

async function withHistoryLock(change) {
  try {
    if (navigator.locks) {
      const options = typeof globalThis.AbortSignal?.timeout === 'function'
        ? { signal: AbortSignal.timeout(5000) }
        : {};
      await navigator.locks.request(STORAGE_KEY, options, change);
    } else {
      change();
    }
  } catch {
    showToast('Could not update history. Check browser storage and try again.');
  }
}

function deleteFromHistory(expectedRaw, index) {
  return withHistoryLock(() => {
    const latest = savedChecks();
    if (latest.raw === undefined) return;
    if (latest.raw !== expectedRaw) {
      renderSavedChecks();
      showToast('History changed. Review the refreshed list before deleting.');
      return;
    }

    if (index !== undefined) {
      if (!latest.items) return;
      latest.items.splice(index, 1);
      saveChecks(latest.items, 'Deleted from this device');
      return;
    }

    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      showToast('Could not clear browser storage.');
      return;
    }
    renderSavedChecks();
    showToast('Cleared saved checks');
  });
}

function saveChecks(items, message) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    showToast('Could not save: check browser storage and free space.');
    return;
  }
  renderSavedChecks();
  showToast(message);
}

function addToHistory(additions, message) {
  return withHistoryLock(() => {
    const history = savedChecks();
    if (!history.items) return;
    if (history.items.length + additions.length > HISTORY_LIMIT) {
      showToast('History limit is 30 checks. Export and remove some before adding more.');
      return;
    }

    const ids = new Set(history.items.map((item) => item.id).filter(Boolean));
    const entries = additions.map((item) => {
      const id = item.id && !ids.has(item.id) ? item.id : crypto.randomUUID();
      ids.add(id);
      return { ...item, id };
    });
    saveChecks([...entries, ...history.items], message);
  });
}

function renderSavedChecks() {
  const history = savedChecks();
  displayedRaw = history.raw;
  const checks = history.items;
  const wrapper = $('#saved-list');

  if (!checks) {
    wrapper.textContent = 'Saved checks unavailable. Check browser storage before making changes.';
    return;
  }

  if (!checks.length) {
    wrapper.innerHTML = '<div class="saved-empty">Nothing saved. Completed checks stay private unless you choose “Save locally.”</div>';
    return;
  }

  wrapper.replaceChildren(
    ...checks.map((check, index) => {
      const card = document.createElement('article');
      card.className = 'saved-card';
      card.setAttribute('data-tilt', '');
      card.dataset.depth = '0.7';

      const title = document.createElement('h3');
      title.textContent = check.messageOmitted ? check.label + ' (imported snapshot)' : check.label;

      const summary = document.createElement('p');
      summary.textContent = `${new Date(check.createdAt).toLocaleDateString()} · ${check.title} · ${check.matches.length} pattern${check.matches.length === 1 ? '' : 's'}`;

      const open = document.createElement('button');
      open.className = 'button ghost';
      open.textContent = 'Review';
      open.onclick = () => {
        renderResult(check);
        location.hash = 'checker';
      };

      const remove = document.createElement('button');
      remove.className = 'link-button danger';
      remove.textContent = 'Delete';
      remove.onclick = () => deleteFromHistory(history.raw, index);

      card.append(title, summary, open, remove);
      initTiltForElement(card);
      return card;
    }),
  );
}

async function shareCheck() {
  if (!currentResult || currentResult.messageOmitted || teamSavePending) {
    return;
  }

  if (!API_BASE) {
    showToast('Team saving unavailable offline');
    return;
  }

  if (hasActiveTeamLink()) {
    showToast('Delete the existing team copy before saving again');
    return;
  }

  const button = $('#share-check');
  teamSavePending = true;
  button.disabled = true;

  try {
    // The API module selects only privacy-safe derived fields; raw message and
    // sender data never leave this device.
    const capability = await createTeamCheck(API_BASE, currentResult);
    rememberTeamSave(capability.id, capability.expiresAt);
    showToast('Saved to team vault');
  } catch (error) {
    showToast('Team save unconfirmed. A team copy may exist. Retry this result before reloading.');
  } finally {
    teamSavePending = false;
    button.disabled = currentResult?.messageOmitted === true;
  }
}

function wireUpForm() {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const alert = $('#form-error');
    alert.hidden = true;

    try {
      renderResult(analyzeOffer(values()));
    } catch (exception) {
      alert.textContent = exception.message;
      alert.hidden = false;
      alert.focus({ preventScroll: true });
      alert.scrollIntoView({
        behavior: prefersReducedMotion.matches ? 'auto' : 'smooth',
        block: 'center',
      });
    }
  });

  form.addEventListener('reset', () => {
    setTimeout(() => {
      currentResult = null;
      $('#output').hidden = true;
      $('#empty-output').hidden = false;
      $('#form-error').hidden = true;
    }, 0);
  });

  $('#sample-button').onclick = () => {
    form.elements.label.value = 'Catalog quality assistant — sample';
    form.elements.channel.value = 'whatsapp';
    form.elements.senderEmail.value = 'talentdesk2026@gmail.com';
    form.elements.message.value =
      'Urgent remote opportunity. Complete sets of product optimization tasks and earn $500 daily. Recharge your account with USDT to unlock your commission. Act now within 2 hours.';
    form.elements.applied.checked = false;
    form.elements.interviewed.checked = false;
    form.elements.verified.checked = false;
    renderResult(analyzeOffer(values()));
    location.hash = 'checker';
  };
}

function wireUpActions() {
  $('#save-check').onclick = () => {
    if (!currentResult) {
      return;
    }

    return addToHistory([currentResult], 'Saved on this device');
  };

  $('#copy-checklist').onclick = async () => {
    if (!currentResult || currentResult.messageOmitted) {
      return;
    }

    const text = `OfferSignal verification checklist — ${currentResult.label}\n\n${currentResult.actions.map((action, index) => `${index + 1}. ${action}`).join('\n')}`;

    try {
      await navigator.clipboard.writeText(text);
      showToast('Checklist copied');
    } catch (error) {
      showToast('Clipboard unavailable');
    }
  };

  $('#export-checks').onclick = () => {
    const history = savedChecks();
    if (!history.items) return;
    const exportItems = history.items.map(({ message, senderEmail, ...rest }) => ({
      ...rest,
      messageOmitted: true,
      senderEmailOmitted: Boolean(senderEmail) || rest.senderEmailOmitted === true,
    }));

    const blob = new Blob(
      [
        JSON.stringify(
          {
            exportedAt: new Date().toISOString(),
            privacyNote: 'Message bodies are omitted from export.',
            checks: exportItems,
          },
          null,
          2,
        ),
      ],
      { type: 'application/json' },
    );

    const anchor = document.createElement('a');
    anchor.href = URL.createObjectURL(blob);
    anchor.download = 'offersignal-checks.json';
    anchor.click();
    URL.revokeObjectURL(anchor.href);
  };

  $('#import-checks').onclick = () => $('#import-checks-file').click();
  $('#import-checks-file').addEventListener('change', async (event) => {
    const [file] = event.target.files || [];
    if (!file) return;
    try {
      assertImportFileSize(file.size);
      const imported = safeParse(await file.text(), { strict: true });
      if (!imported.length) throw new Error('no valid checks');
      const suffix = imported.length === 1 ? '' : 's';
      await addToHistory(imported, 'Imported ' + imported.length + ' check' + suffix);
    } catch (error) {
      showToast(error instanceof RangeError
        ? error.message
        : 'Import failed: choose an OfferSignal JSON export');
    } finally {
      event.target.value = '';
    }
  });

  $('#share-check').onclick = shareCheck;

  $('#copy-team-link').onclick = async () => {
    if (!hasActiveTeamLink()) {
      return;
    }

    try {
      await navigator.clipboard.writeText(teamSave.url);
      showToast('Team retrieval URL copied');
    } catch {
      showToast('Clipboard unavailable');
    }
  };

  $('#delete-team-copy').onclick = async () => {
    if (!hasActiveTeamLink()) {
      return;
    }

    const deleting = teamSave;
    const button = $('#delete-team-copy');
    button.disabled = true;
    try {
      const status = await deleteTeamCheck(API_BASE, teamSave.id);
      // Expiry may have freed the controls for another save during the request.
      if (teamSave !== deleting) return;
      clearTeamSave();
      showToast(status === 204
        ? 'Team copy deleted'
        : 'Team copy was already absent; local link cleared');
    } catch {
      if (teamSave !== deleting) return;
      showToast('Could not delete the team copy');
    } finally {
      button.disabled = false;
    }
  };

  $('#clear-checks').onclick = () => {
    const snapshot = displayedRaw;
    if (confirm('Delete all locally saved OfferSignal checks?')) {
      return deleteFromHistory(snapshot);
    }
  };
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) {
    return;
  }

  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

function bootstrap() {
  if (!prefersReducedMotion.matches) {
    initTiltScenes();
  }

  wireUpForm();
  wireUpActions();
  renderSavedChecks();
  restoreTeamSave();
  window.addEventListener('pageshow', scheduleTeamExpiry);
  document.addEventListener('visibilitychange', scheduleTeamExpiry);
  registerServiceWorker();
}

prefersReducedMotion.addEventListener('change', () => {
  if (!prefersReducedMotion.matches) {
    initTiltScenes();
  }
});

bootstrap();
