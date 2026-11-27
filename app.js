(() => {
  'use strict';

  const STORAGE_KEY = 'subnet-ipam-v1';
  const MIGRATION_KEY = 'subnet-ipam-v1-migrated';
  const MAX_GENERATED_SUBNETS = 1024;
  const emptyState = () => ({ blocks: [], subnets: [], assignments: [] });
  const elements = {};
  const ids = [
    'notice', 'stat-blocks', 'stat-subnets', 'stat-assignments', 'stat-conflicts',
    'block-count', 'subnet-count', 'assignment-count', 'blocks-list', 'subnets-list',
    'assignments-list', 'split-block', 'manual-block', 'assignment-subnet', 'search-result'
  ];
  ids.forEach((id) => { elements[id] = document.getElementById(id); });

  let state = emptyState();
  let revision = 0;
  let noticeTimer;
  const selectedSubnetIds = new Set();

  async function apiRequest(url, options) {
    try {
      const requestOptions = { credentials: 'same-origin', ...options };
      if (requestOptions.body) {
        requestOptions.headers = { 'Content-Type': 'application/json', ...requestOptions.headers };
      }
      const response = await fetch(url, requestOptions);
      let result;
      try {
        result = await response.json();
      } catch {
        const error = new Error(response.status === 404
          ? 'A static server is running on this port instead of the IPAM backend. Stop the Python server, run "npm start" in the project folder, and refresh this page.'
          : 'The local server returned an invalid response. Start the IPAM backend with "npm start" and refresh this page.');
        error.status = response.status;
        throw error;
      }
      if (!response.ok) {
        const error = new Error(result.error || `Request failed (${response.status}).`);
        error.status = response.status;
        throw error;
      }
      return result;
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error('Cannot reach the IPAM server. Start it with "npm start" in the project folder, then refresh this page.');
      }
      throw error;
    }
  }

  async function saveState(nextState) {
    try {
      const result = await apiRequest('/api/state', {
        method: 'PUT',
        body: JSON.stringify({ state: nextState, revision })
      });
      state = nextState;
      revision = result.revision;
      render();
      return true;
    } catch (error) {
      if (error.status === 401) {
        showAuthScreen('Your session expired. Sign in again.');
      } else {
        showNotice(`Could not save your changes: ${error.message}`, 'error');
      }
      return false;
    }
  }

  function showAuthMessage(message) {
    const element = document.getElementById('auth-message');
    element.textContent = message || '';
    element.hidden = !message;
  }

  function configureAuthForm(setupRequired) {
    document.getElementById('auth-title').textContent = setupRequired ? 'Set up your account' : 'Welcome back';
    document.getElementById('auth-description').textContent = setupRequired
      ? 'Create the owner login for this IPAM workspace.'
      : 'Sign in to manage your IP address workspace.';
    document.getElementById('auth-confirm-field').hidden = !setupRequired;
    document.getElementById('auth-confirm-password').required = setupRequired;
    document.getElementById('auth-password').autocomplete = setupRequired ? 'new-password' : 'current-password';
    document.getElementById('auth-submit').textContent = setupRequired ? 'Create account' : 'Sign in';
    document.getElementById('auth-form').dataset.setupRequired = String(setupRequired);
  }

  function showAuthScreen(message) {
    document.getElementById('app-view').hidden = true;
    document.getElementById('auth-screen').hidden = false;
    document.getElementById('auth-form').hidden = false;
    document.getElementById('auth-footnote').textContent = 'Single owner account · Data stays on this computer';
    configureAuthForm(false);
    showAuthMessage(message);
  }

  function showServerUnavailable(message) {
    document.getElementById('app-view').hidden = true;
    document.getElementById('auth-screen').hidden = false;
    document.getElementById('auth-title').textContent = 'IPAM server unavailable';
    document.getElementById('auth-description').textContent = 'This page needs the Node.js backend to create an account or sign in.';
    document.getElementById('auth-form').hidden = true;
    document.getElementById('auth-footnote').textContent = 'Start the backend, then refresh this page';
    showAuthMessage(message);
  }

  function showApp(username) {
    document.getElementById('auth-screen').hidden = true;
    document.getElementById('app-view').hidden = false;
    document.getElementById('username-display').textContent = username;
  }

  function hasStateData(value) {
    return value.blocks.length > 0 || value.subnets.length > 0 || value.assignments.length > 0;
  }

  function markMigrationComplete() {
    try {
      localStorage.setItem(MIGRATION_KEY, 'done');
    } catch (error) {
      showNotice(`Could not save the browser data migration status: ${error.message}`, 'warning');
    }
  }

  async function loadAuthenticatedState() {
    let result = await apiRequest('/api/state');
    let migrationComplete = false;
    try {
      migrationComplete = localStorage.getItem(MIGRATION_KEY) === 'done';
    } catch (error) {
      showNotice(`Could not check the browser data migration status: ${error.message}`, 'error');
      migrationComplete = true;
    }

    if (!migrationComplete) {
      let legacyState;
      try {
        const saved = localStorage.getItem(STORAGE_KEY);
        legacyState = saved ? JSON.parse(saved) : emptyState();
        if (!legacyState || !Array.isArray(legacyState.blocks)
          || !Array.isArray(legacyState.subnets) || !Array.isArray(legacyState.assignments)) {
          throw new Error('The saved browser data has an unexpected format.');
        }
      } catch (error) {
        showNotice(`Could not read the previous browser data: ${error.message}. The original copy was left untouched.`, 'error');
        legacyState = emptyState();
      }

      if (result.empty && hasStateData(legacyState)) {
        try {
          result = await apiRequest('/api/migrate', {
            method: 'POST',
            body: JSON.stringify({ state: legacyState })
          });
          showNotice('Your previous browser data has been imported into the local database. The browser backup was kept.', 'success');
          markMigrationComplete();
        } catch (error) {
          if (error.status === 409) {
            result = await apiRequest('/api/state');
            showNotice('The server already has IPAM data, so the browser backup was not imported. The backup remains in this browser.', 'warning');
            markMigrationComplete();
          } else {
            showNotice(`Could not import the previous browser data: ${error.message}. The browser backup was kept.`, 'error');
          }
        }
      } else {
        markMigrationComplete();
        if (!result.empty && hasStateData(legacyState)) {
          showNotice('The server already has IPAM data. The older browser copy was kept as a backup and was not imported.', 'warning');
        }
      }
    }

    state = result.state;
    revision = result.revision;
    render();
  }

  async function initialize() {
    try {
      const status = await apiRequest('/api/auth/status');
      configureAuthForm(status.setupRequired);
      if (status.authenticated) {
        showApp(status.username);
        await loadAuthenticatedState();
      } else {
        document.getElementById('app-view').hidden = true;
        document.getElementById('auth-screen').hidden = false;
      }
    } catch (error) {
      showServerUnavailable(error.message);
    }
  }

  function showNotice(message, type) {
    const notice = elements.notice;
    notice.textContent = message;
    notice.className = `notice${type ? ` ${type}` : ''}`;
    notice.hidden = false;
    window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => { notice.hidden = true; }, 7000);
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
  }

  function createId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function parseIPv4(input) {
    const parts = input.trim().split('.');
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
      throw new Error('Enter a valid IPv4 address, such as 10.0.1.12.');
    }
    const octets = parts.map(Number);
    if (octets.some((octet) => octet < 0 || octet > 255)) {
      throw new Error('Each IPv4 address octet must be between 0 and 255.');
    }
    return (((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3]);
  }

  function formatIPv4(value) {
    return [
      Math.floor(value / 16777216) % 256,
      Math.floor(value / 65536) % 256,
      Math.floor(value / 256) % 256,
      value % 256
    ].join('.');
  }

  function parseCIDR(value) {
    const parts = value.trim().split('/');
    if (parts.length !== 2 || !/^\d{1,2}$/.test(parts[1])) {
      throw new Error('Enter a network in CIDR format, such as 10.0.0.0/16.');
    }
    const prefix = Number(parts[1]);
    if (prefix < 0 || prefix > 32) throw new Error('IPv4 prefix length must be between /0 and /32.');
    const address = parseIPv4(parts[0]);
    const size = 2 ** (32 - prefix);
    const start = Math.floor(address / size) * size;
    return { start, end: start + size - 1, prefix, size, cidr: `${formatIPv4(start)}/${prefix}` };
  }

  function contains(range, address) {
    return address >= range.start && address <= range.end;
  }

  function overlaps(first, second) {
    return first.start <= second.end && second.start <= first.end;
  }

  function getRange(item) {
    return parseCIDR(item.cidr);
  }

  function subnetConflicts(subnet, exceptId) {
    const candidate = getRange(subnet);
    return state.subnets.filter((other) => other.id !== exceptId && overlaps(candidate, getRange(other)));
  }

  function networkConflicts(block) {
    const candidate = getRange(block);
    return state.blocks.filter((other) => other.id !== block.id && overlaps(candidate, getRange(other)));
  }

  function getParent(subnet) {
    return state.blocks.find((block) => block.id === subnet.blockId);
  }

  function getUsableCapacity(subnet) {
    const range = getRange(subnet);
    return range.prefix <= 30 ? range.size - 2 : range.size;
  }

  function getSubnetUsage(subnet) {
    return state.assignments.filter((assignment) => assignment.subnetId === subnet.id).length;
  }

  function getUsableBounds(subnet) {
    const range = getRange(subnet);
    if (range.prefix <= 30) return { start: range.start + 1, end: range.end - 1 };
    return { start: range.start, end: range.end };
  }

  function makeSelectOptions(select, placeholder, items, labelFor) {
    const previousValue = select.value;
    select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>${items.map((item) =>
      `<option value="${escapeHtml(item.id)}">${escapeHtml(labelFor(item))}</option>`
    ).join('')}`;
    if (items.some((item) => item.id === previousValue)) select.value = previousValue;
  }

  function render() {
    renderStats();
    renderBlocks();
    renderSubnets();
    renderAssignments();
    renderSelects();
  }

  function renderStats() {
    const conflictCount = state.subnets.reduce((sum, subnet) => sum + (subnetConflicts(subnet, subnet.id).length > 0 ? 1 : 0), 0);
    elements['stat-blocks'].textContent = state.blocks.length;
    elements['stat-subnets'].textContent = state.subnets.length;
    elements['stat-assignments'].textContent = state.assignments.length;
    elements['stat-conflicts'].textContent = conflictCount;
    elements['stat-conflicts'].classList.toggle('conflict-value', conflictCount > 0);
    elements['block-count'].textContent = `${state.blocks.length} ${state.blocks.length === 1 ? 'block' : 'blocks'}`;
    elements['subnet-count'].textContent = `${state.subnets.length} ${state.subnets.length === 1 ? 'subnet' : 'subnets'}`;
    elements['assignment-count'].textContent = `${state.assignments.length} ${state.assignments.length === 1 ? 'address' : 'addresses'}`;
  }

  function renderBlocks() {
    const container = elements['blocks-list'];
    if (!state.blocks.length) {
      container.innerHTML = '<div class="empty-state">No network blocks yet. Add a CIDR block above to get started.</div>';
      return;
    }
    container.innerHTML = state.blocks.map((block) => {
      const networkOverlaps = networkConflicts(block);
      const subnetCount = state.subnets.filter((subnet) => subnet.blockId === block.id).length;
      return `<div class="block-row">
        <div class="block-main"><span class="block-glyph" aria-hidden="true">◫</span>
          <div><div class="block-name">${escapeHtml(block.name)}</div><div class="block-cidr">${escapeHtml(block.cidr)}</div></div>
        </div>
        <div class="block-meta"><span>${subnetCount} ${subnetCount === 1 ? 'subnet' : 'subnets'}</span>
          ${networkOverlaps.length ? '<span class="warning-chip">Overlapping block</span>' : ''}
          <button class="mini-button delete-button" type="button" data-action="delete-block" data-id="${escapeHtml(block.id)}" aria-label="Delete ${escapeHtml(block.name)}">Delete</button>
        </div>
      </div>`;
    }).join('');
  }

  function renderSubnets() {
    const container = elements['subnets-list'];
    if (!state.subnets.length) {
      container.innerHTML = '<div class="empty-state">No subnets yet. Split a network block or add one above.</div>';
      updateSubnetSelectionControls();
      return;
    }
    const expandedBlocks = new Set(Array.from(container.querySelectorAll('details[open]'), (details) => details.dataset.blockId));
    const groups = new Map();
    state.blocks.forEach((block) => groups.set(block.id, { block, subnets: [] }));
    state.subnets.forEach((subnet) => {
      const parent = getParent(subnet);
      const key = parent ? parent.id : 'unknown';
      if (!groups.has(key)) groups.set(key, { block: parent, subnets: [] });
      groups.get(key).subnets.push(subnet);
    });

    container.innerHTML = Array.from(groups.entries()).filter(([, group]) => group.subnets.length).map(([id, group]) => {
      const title = group.block
        ? `${escapeHtml(group.block.name)} · ${escapeHtml(group.block.cidr)}`
        : 'Unknown parent block';
      const open = expandedBlocks.has(id) ? ' open' : '';
      return `<details class="subnet-group" data-block-id="${escapeHtml(id)}"${open}>
        <summary class="subnet-group-summary">
          <span class="subnet-group-title">${title}</span>
          <span class="subnet-group-count">${group.subnets.length} ${group.subnets.length === 1 ? 'subnet' : 'subnets'}</span>
        </summary>
        ${renderSubnetTable(group.subnets)}
      </details>`;
    }).join('');
    updateSubnetSelectionControls();
  }

  function renderSubnetTable(subnets) {
    const rows = subnets.map((subnet) => {
      const conflicts = subnetConflicts(subnet, subnet.id);
      const used = getSubnetUsage(subnet);
      const capacity = getUsableCapacity(subnet);
      const percentage = capacity ? Math.min(100, Math.round(used / capacity * 100)) : 0;
      const parent = getParent(subnet);
      return `<tr class="${conflicts.length ? 'overlap-row' : ''}">
        <td><input class="subnet-select" type="checkbox" data-select-subnet="${escapeHtml(subnet.id)}" aria-label="Select ${escapeHtml(subnet.cidr)}"></td>
        <td><div class="label-edit"><input aria-label="Subnet label" data-label-id="${escapeHtml(subnet.id)}" value="${escapeHtml(subnet.name)}" maxlength="80">
          <button type="button" class="mini-button" data-action="save-label" data-id="${escapeHtml(subnet.id)}" aria-label="Save subnet label">Save</button></div></td>
        <td class="mono">${escapeHtml(subnet.cidr)}</td>
        <td>${escapeHtml(parent ? parent.name : 'Unknown block')}</td>
        <td><div class="usage"><div class="usage-caption"><span>${used} of ${capacity} used</span><span>${percentage}%</span></div>
          <div class="progress-track"><div class="progress-fill" style="width:${percentage}%"></div></div></div></td>
        <td>${conflicts.length ? `<span class="warning-chip" title="${escapeHtml(conflicts.map((item) => item.cidr).join(', '))}">Overlap</span>` : '<span class="muted-dash">—</span>'}</td>
        <td><button type="button" class="mini-button delete-button" data-action="delete-subnet" data-id="${escapeHtml(subnet.id)}" aria-label="Delete subnet ${escapeHtml(subnet.cidr)}">Delete</button></td>
      </tr>`;
    }).join('');
    return `<div class="table-wrap"><table><thead><tr><th>Select</th><th>Label</th><th>Subnet</th><th>Parent block</th><th>Utilization</th><th>Warnings</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function updateSubnetSelectionControls() {
    const subnetIds = new Set(state.subnets.map((subnet) => subnet.id));
    for (const id of selectedSubnetIds) {
      if (!subnetIds.has(id)) selectedSubnetIds.delete(id);
    }

    const count = selectedSubnetIds.size;
    const selectAllButton = document.getElementById('select-all-subnets');
    const clearButton = document.getElementById('clear-subnet-selection');
    const deleteButton = document.getElementById('delete-selected-subnets');
    document.getElementById('selected-subnet-count').textContent = `${count} selected`;
    selectAllButton.disabled = state.subnets.length === 0;
    selectAllButton.textContent = count === state.subnets.length && count > 0
      ? 'Deselect all'
      : `Select all ${state.subnets.length}`;
    clearButton.disabled = count === 0;
    deleteButton.disabled = count === 0;
    document.querySelectorAll('[data-select-subnet]').forEach((checkbox) => {
      checkbox.checked = selectedSubnetIds.has(checkbox.dataset.selectSubnet);
    });
  }

  document.getElementById('select-all-subnets').addEventListener('click', () => {
    if (selectedSubnetIds.size === state.subnets.length) {
      selectedSubnetIds.clear();
    } else {
      state.subnets.forEach((subnet) => selectedSubnetIds.add(subnet.id));
    }
    updateSubnetSelectionControls();
  });

  document.getElementById('clear-subnet-selection').addEventListener('click', () => {
    selectedSubnetIds.clear();
    updateSubnetSelectionControls();
  });

  document.getElementById('delete-selected-subnets').addEventListener('click', async () => {
    const selected = state.subnets.filter((subnet) => selectedSubnetIds.has(subnet.id));
    if (!selected.length) return;
    const selectedIds = new Set(selected.map((subnet) => subnet.id));
    const assignmentCount = state.assignments.filter((assignment) => selectedIds.has(assignment.subnetId)).length;
    const subnetLabel = selected.length === 1 ? 'subnet' : 'subnets';
    const assignmentLabel = assignmentCount === 1 ? 'IP assignment' : 'IP assignments';
    const assignmentMessage = assignmentCount
      ? ` and ${assignmentCount} ${assignmentLabel}`
      : '';
    if (!window.confirm(`Delete ${selected.length} selected ${subnetLabel}${assignmentMessage}? The parent network block will remain. This cannot be undone.`)) return;

    const result = await saveState({
      ...state,
      subnets: state.subnets.filter((subnet) => !selectedIds.has(subnet.id)),
      assignments: state.assignments.filter((assignment) => !selectedIds.has(assignment.subnetId))
    });
    if (result) {
      showNotice(`Deleted ${selected.length} ${subnetLabel}${assignmentCount ? ` and ${assignmentCount} ${assignmentLabel}` : ''}. You can now delete the empty network block.`, 'success');
    }
  });

  document.addEventListener('change', (event) => {
    const checkbox = event.target.closest('input[data-select-subnet]');
    if (!checkbox) return;
    if (checkbox.checked) selectedSubnetIds.add(checkbox.dataset.selectSubnet);
    else selectedSubnetIds.delete(checkbox.dataset.selectSubnet);
    updateSubnetSelectionControls();
  });

  function renderAssignments() {
    const container = elements['assignments-list'];
    if (!state.assignments.length) {
      container.innerHTML = '<div class="empty-state">No IP addresses assigned yet. Use the form above to record a device.</div>';
      return;
    }
    const rows = state.assignments.slice().sort((a, b) => parseIPv4(a.ip) - parseIPv4(b.ip)).map((assignment) => {
      const subnet = state.subnets.find((item) => item.id === assignment.subnetId);
      return `<tr><td class="mono">${escapeHtml(assignment.ip)}</td>
        <td><strong class="device-name">${escapeHtml(assignment.device)}</strong></td>
        <td>${escapeHtml(subnet ? subnet.name : 'Unknown subnet')}</td>
        <td>${escapeHtml(assignment.owner || '—')}</td>
        <td>${escapeHtml(assignment.createdAt || '')}</td>
        <td><button type="button" class="mini-button delete-button" data-action="delete-assignment" data-id="${escapeHtml(assignment.id)}" aria-label="Remove assignment for ${escapeHtml(assignment.ip)}">Remove</button></td></tr>`;
    }).join('');
    container.innerHTML = `<table><thead><tr><th>IP address</th><th>Device</th><th>Subnet</th><th>Assigned to</th><th>Added</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function renderSelects() {
    makeSelectOptions(document.getElementById('split-block'), 'Select a network block', state.blocks, (block) => `${block.name} · ${block.cidr}`);
    makeSelectOptions(document.getElementById('manual-block'), 'Select a parent network', state.blocks, (block) => `${block.name} · ${block.cidr}`);
    makeSelectOptions(document.getElementById('assignment-subnet'), 'Select a subnet', state.subnets, (subnet) => `${subnet.name} · ${subnet.cidr}`);
  }

  document.getElementById('auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const setupRequired = form.dataset.setupRequired === 'true';
    const username = document.getElementById('auth-username').value.trim();
    const password = document.getElementById('auth-password').value;
    const confirmPassword = document.getElementById('auth-confirm-password').value;
    if (setupRequired && password !== confirmPassword) {
      showAuthMessage('The passwords do not match.');
      return;
    }

    const button = document.getElementById('auth-submit');
    button.disabled = true;
    showAuthMessage('');
    try {
      const result = await apiRequest(setupRequired ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password })
      });
      showApp(result.username);
      await loadAuthenticatedState();
    } catch (error) {
      if (error.status === 409 && setupRequired) {
        configureAuthForm(false);
        showAuthMessage('An account already exists. Sign in with that account.');
      } else {
        if (error.status === 404 || !error.status) showServerUnavailable(error.message);
        else showAuthMessage(error.message);
      }
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById('logout-button').addEventListener('click', async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
      state = emptyState();
      revision = 0;
      document.getElementById('auth-username').value = '';
      document.getElementById('auth-password').value = '';
      document.getElementById('auth-confirm-password').value = '';
      showAuthScreen('');
    } catch (error) {
      showNotice(`Could not sign out: ${error.message}`, 'error');
    }
  });

  document.getElementById('block-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const name = document.getElementById('block-name').value.trim();
      if (!name) throw new Error('Enter a name for the network block.');
      const range = parseCIDR(document.getElementById('block-cidr').value);
      const block = { id: createId(), name, cidr: range.cidr };
      const conflicts = networkConflicts(block);
      if (conflicts.length && !window.confirm(`This block overlaps ${conflicts.map((item) => `${item.name} (${item.cidr})`).join(', ')}. Add it anyway?`)) return;
      if (await saveState({ ...state, blocks: [...state.blocks, block] })) {
        form.reset();
        showNotice(`Added network block ${block.cidr}.`, 'success');
      }
    } catch (error) { showNotice(error.message, 'error'); }
  });

  document.getElementById('split-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const block = state.blocks.find((item) => item.id === document.getElementById('split-block').value);
      if (!block) throw new Error('Select a network block to split.');
      const parent = getRange(block);
      const prefixText = document.getElementById('split-prefix').value;
      if (!/^\d{1,2}$/.test(prefixText)) throw new Error('Enter a prefix length between 0 and 32.');
      const prefix = Number(prefixText);
      if (prefix < parent.prefix || prefix > 32) throw new Error(`The subnet prefix must be between /${parent.prefix} and /32.`);
      const count = 2 ** (prefix - parent.prefix);
      if (count > MAX_GENERATED_SUBNETS) throw new Error(`This would create ${count.toLocaleString()} subnets. The limit per split is ${MAX_GENERATED_SUBNETS}; use a longer prefix or add subnets individually.`);
      const size = 2 ** (32 - prefix);
      const additions = [];
      for (let index = 0; index < count; index += 1) {
        const rangeStart = parent.start + index * size;
        const cidr = `${formatIPv4(rangeStart)}/${prefix}`;
        if (!state.subnets.some((subnet) => subnet.blockId === block.id && subnet.cidr === cidr)) {
          additions.push({ id: createId(), blockId: block.id, cidr, name: `Subnet ${cidr}` });
        }
      }
      if (!additions.length) throw new Error('All subnets for this split already exist.');
      const conflicting = additions.filter((subnet) => subnetConflicts(subnet).length > 0);
      if (conflicting.length && !window.confirm(`${conflicting.length} generated subnet(s) overlap existing subnets. Add them anyway?`)) return;
      if (await saveState({ ...state, subnets: [...state.subnets, ...additions] })) {
        showNotice(`Created ${additions.length} subnet${additions.length === 1 ? '' : 's'} from ${block.cidr}. Rename them in the subnet list.`, 'success');
      }
    } catch (error) { showNotice(error.message, 'error'); }
  });

  document.getElementById('manual-subnet-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const block = state.blocks.find((item) => item.id === document.getElementById('manual-block').value);
      if (!block) throw new Error('Select a parent network block.');
      const range = parseCIDR(document.getElementById('manual-cidr').value);
      const parent = getRange(block);
      if (range.start < parent.start || range.end > parent.end) throw new Error(`${range.cidr} is not contained within ${block.cidr}.`);
      if (state.subnets.some((subnet) => subnet.blockId === block.id && subnet.cidr === range.cidr)) throw new Error(`${range.cidr} already exists in this block.`);
      const name = document.getElementById('manual-label').value.trim();
      if (!name) throw new Error('Enter a label for this subnet.');
      const subnet = { id: createId(), blockId: block.id, cidr: range.cidr, name };
      const conflicts = subnetConflicts(subnet);
      if (conflicts.length && !window.confirm(`${range.cidr} overlaps ${conflicts.map((item) => `${item.name} (${item.cidr})`).join(', ')}. Add it anyway?`)) return;
      if (await saveState({ ...state, subnets: [...state.subnets, subnet] })) {
        form.reset();
        showNotice(`Added subnet ${range.cidr}.`, 'success');
      }
    } catch (error) { showNotice(error.message, 'error'); }
  });

  document.getElementById('assignment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      const subnet = state.subnets.find((item) => item.id === document.getElementById('assignment-subnet').value);
      if (!subnet) throw new Error('Select a subnet for this IP assignment.');
      const ipInput = document.getElementById('assignment-ip').value;
      const address = parseIPv4(ipInput);
      const range = getRange(subnet);
      if (!contains(range, address)) throw new Error(`${ipInput} is outside the selected subnet ${subnet.cidr}.`);
      const usable = getUsableBounds(subnet);
      if (address < usable.start || address > usable.end) throw new Error(`${formatIPv4(address)} is a network or broadcast address and cannot be assigned in ${subnet.cidr}.`);
      if (state.assignments.some((assignment) => parseIPv4(assignment.ip) === address)) throw new Error(`${formatIPv4(address)} is already assigned. Search or remove the existing assignment first.`);
      const device = document.getElementById('assignment-device').value.trim();
      if (!device) throw new Error('Enter the device using this address.');
      const owner = document.getElementById('assignment-owner').value.trim();
      const assignment = { id: createId(), subnetId: subnet.id, ip: formatIPv4(address), device, owner, createdAt: new Date().toLocaleDateString() };
      if (await saveState({ ...state, assignments: [...state.assignments, assignment] })) {
        form.reset();
        showNotice(`Assigned ${assignment.ip} to ${device}.`, 'success');
      }
    } catch (error) { showNotice(error.message, 'error'); }
  });

  document.getElementById('search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    try {
      const address = parseIPv4(document.getElementById('search-ip').value);
      const formatted = formatIPv4(address);
      const assignment = state.assignments.find((item) => parseIPv4(item.ip) === address);
      const containingSubnets = state.subnets.filter((subnet) => contains(getRange(subnet), address))
        .sort((a, b) => getRange(b).prefix - getRange(a).prefix);
      const subnet = assignment ? state.subnets.find((item) => item.id === assignment.subnetId) : containingSubnets[0];
      const parent = subnet ? getParent(subnet) : state.blocks.filter((block) => contains(getRange(block), address))
        .sort((a, b) => getRange(b).prefix - getRange(a).prefix)[0];
      if (!assignment && !subnet && !parent) {
        elements['search-result'].innerHTML = `<div class="result-not-found"><strong>${escapeHtml(formatted)}</strong> is not in any registered network block or subnet.</div>`;
        return;
      }
      elements['search-result'].innerHTML = `<div class="result-heading"><span class="result-icon" aria-hidden="true">${assignment ? '✓' : '⌕'}</span>
          <strong>${assignment ? 'Address assigned' : 'Address found in managed range'}</strong></div>
        <div class="result-grid">
          <div class="result-item"><span>IP address</span><strong class="mono">${escapeHtml(formatted)}</strong></div>
          <div class="result-item"><span>Device</span><strong>${escapeHtml(assignment ? assignment.device : 'Unassigned')}</strong></div>
          <div class="result-item"><span>Assigned to</span><strong>${escapeHtml(assignment ? assignment.owner || '—' : '—')}</strong></div>
          <div class="result-item"><span>Subnet</span><strong>${escapeHtml(subnet ? `${subnet.name} · ${subnet.cidr}` : 'No subnet registered')}</strong></div>
          <div class="result-item"><span>Parent network</span><strong>${escapeHtml(parent ? `${parent.name} · ${parent.cidr}` : 'No parent block')}</strong></div>
          <div class="result-item"><span>Status</span><strong>${assignment ? 'Assigned' : 'Available / not recorded'}</strong></div>
        </div>`;
    } catch (error) {
      elements['search-result'].innerHTML = `<div class="result-not-found">${escapeHtml(error.message)}</div>`;
    }
  });

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const { action, id } = button.dataset;
    if (action === 'save-label') {
      const input = document.querySelector(`[data-label-id="${CSS.escape(id)}"]`);
      const name = input ? input.value.trim() : '';
      if (!name) { showNotice('Subnet labels cannot be empty.', 'error'); return; }
      const nextState = { ...state, subnets: state.subnets.map((subnet) => subnet.id === id ? { ...subnet, name } : subnet) };
      if (await saveState(nextState)) showNotice('Subnet label updated.', 'success');
    }
    if (action === 'delete-block') {
      const block = state.blocks.find((item) => item.id === id);
      if (!block) return;
      if (state.subnets.some((subnet) => subnet.blockId === id)) {
        showNotice('Delete this block’s subnets before deleting the network block.', 'warning');
        return;
      }
      if (!window.confirm(`Delete network block ${block.name} (${block.cidr})?`)) return;
      await saveState({ ...state, blocks: state.blocks.filter((item) => item.id !== id) });
    }
    if (action === 'delete-subnet') {
      const subnet = state.subnets.find((item) => item.id === id);
      if (!subnet) return;
      if (state.assignments.some((assignment) => assignment.subnetId === id)) {
        showNotice('Remove this subnet’s IP assignments before deleting it.', 'warning');
        return;
      }
      if (!window.confirm(`Delete subnet ${subnet.name} (${subnet.cidr})?`)) return;
      await saveState({ ...state, subnets: state.subnets.filter((item) => item.id !== id) });
    }
    if (action === 'delete-assignment') {
      const assignment = state.assignments.find((item) => item.id === id);
      if (!assignment || !window.confirm(`Remove the assignment for ${assignment.ip}?`)) return;
      await saveState({ ...state, assignments: state.assignments.filter((item) => item.id !== id) });
    }
  });

  initialize();
})();
