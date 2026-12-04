// Skills are scripted playbooks for tasks a small model cannot be trusted to improvise.
// The agent runs the steps itself; this file holds the matching and the domain knowledge.

export const AZURE_PORTAL = 'portal.azure.com';
// The portal draws resource lists in iframes served from these hosts, so reading them needs this permission too.
export const AZURE_FRAME_ORIGIN = 'https://*.reactblade.portal.azure.net/*';

const FABRIC = /\bfabric\b/i;
const PROBLEM =
  /\b(check|\w*shoot\w*|trou?bl\w*|diagnos\w*|investigate|why|not\s+working|isn'?t\s+working|aren'?t\s+working|doesn'?t\s+work|won'?t\s+(load|open|work)|broken|fail\w*|issues?|problems?|errors?|status|state|paused|resume|fix|down|slow|stuck|facing|can'?t|cannot|unable|not\s+responding|outage)\b/i;

// Web apps with a scripted "find it, open it" playbook. url() builds a deep link so no UI hunting is needed.
const q = encodeURIComponent;
export const APPS = [
  {
    id: 'google-drive',
    title: 'Google Drive',
    host: 'drive.google.com',
    words: /\b(google\s+)?drive\b/i,
    verbs: /\b(open|find|search|get|show|look\s+for|locate|where)\b/i,
    url: (query) => (query ? `https://drive.google.com/drive/search?q=${q(query)}` : 'https://drive.google.com/drive/my-drive'),
    open: true,
  },
  {
    id: 'gmail',
    title: 'Gmail',
    host: 'mail.google.com',
    words: /\b(gmail|e-?mails?|inbox|mails?)\b/i,
    verbs: /\b(open|find|search|read|check|show|get|latest|unread|summari[sz]e|look\s+for|any)\b/i,
    skip: /\b(send|compose|reply|write|draft|forward|delete)\b/i,
    url: (query) => (query ? `https://mail.google.com/mail/u/0/#search/${q(query)}` : 'https://mail.google.com/mail/u/0/#inbox'),
    open: true,
  },
  {
    id: 'linkedin',
    title: 'LinkedIn',
    host: 'www.linkedin.com',
    words: /\blinked\s?in\b/i,
    verbs: /\b(open|find|search|show|check|look\s+for|get|go\s+to|read)\b/i,
    skip: /\b(connect|message\s+\w+\s+saying|send|post|apply)\b/i,
    url: (query, text) => {
      if (/\bjobs?\b/i.test(text)) return `https://www.linkedin.com/jobs/search/?keywords=${q(query)}`;
      if (/\b(messages?|messaging|inbox|chats?)\b/i.test(text)) return 'https://www.linkedin.com/messaging/';
      if (/\bnotifications?\b/i.test(text)) return 'https://www.linkedin.com/notifications/';
      if (/\b(posts?|content)\b/i.test(text) && query) return `https://www.linkedin.com/search/results/content/?keywords=${q(query)}`;
      if (/\b(my network|connections?|invitations?)\b/i.test(text)) return 'https://www.linkedin.com/mynetwork/';
      if (query) return `https://www.linkedin.com/search/results/people/?keywords=${q(query)}`;
      return 'https://www.linkedin.com/feed/';
    },
    open: false,
  },
];

const FILLER = /\b(please|can|could|you|my|the|a|an|me|in|on|from|for|of|to|and|is|are|any|all|new|latest|recent|open|find|search|show|get|check|read|look|locate|where|go|about|with|named|called|file|files|document|documents|doc|docs|folder|folders|google|drive|gmail|email|emails|e-mail|mail|mails|inbox|linkedin|linked|in|profile|profiles|people|person|jobs?|posts?|messages?|notifications?|unread|summari[sz]e|that|this|it)\b/gi;

/** Search words left after removing the command and app words; "from X" in mail becomes from:X. */
export function appQuery(app, text) {
  let t = String(text ?? '');
  const from = app.id === 'gmail' ? t.match(/\bfrom\s+([\w.@-]+)/i) : null;
  if (from) t = t.replace(from[0], ' ');
  const words = t.replace(FILLER, ' ').replace(/[^\w@.\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  return [from ? `from:${from[1]}` : '', words].filter(Boolean).join(' ');
}

export const COST_ANALYSIS_URL = 'https://portal.azure.com/#view/Microsoft_Azure_CostManagement/Menu/~/costanalysis';
const COST = /\b(costs?|spend\w*|billing|bills?|budgets?|expens\w*|utili[sz]ation|burn)\b/i;
const COST_CONTEXT = /\b(azure|subscription|portal|cloud|fabric|resource group|capacity|sandbox)\b/i;
const COST_VERB = /\b(check|analy[sz]e|analysis|show|how much|why|what|review|breakdown|report|high|increase|trend|forecast|utili[sz]ation|open)\b/i;

/** Currency figures next to cost labels on a Cost analysis page, e.g. [{ label: 'Actual cost', amount: '$1,204.55' }]. */
export function costFacts(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ');
  const out = [];
  const re = /(Actual cost|Forecast(?:ed)?(?: cost)?|Budget|Total(?: cost)?|Amortized cost)\b[^\d$€£₹]{0,40}([$€£₹]\s?[\d,]+(?:\.\d+)?(?:\s?[KMB]\b)?)/gi;
  for (let m = re.exec(flat); m && out.length < 6; m = re.exec(flat)) {
    if (!out.some((o) => o.label.toLowerCase() === m[1].toLowerCase() && o.amount === m[2])) out.push({ label: m[1], amount: m[2].replace(/\s+/g, '') });
  }
  return out;
}

export const hasMoney = (text) => /[$€£₹]\s?\d/.test(String(text ?? ''));

export const SKILLS = [
  { id: 'azure-cost', title: 'Azure cost analysis', matches: (text) => COST.test(text) && COST_CONTEXT.test(text) && COST_VERB.test(text) && !/\b(send|email|buy|purchase)\b/i.test(text) },
  { id: 'fabric-capacity', title: 'Fabric capacity check', matches: (text) => FABRIC.test(text) && PROBLEM.test(text) },
  ...APPS.map((app) => ({ id: app.id, title: app.title, app, matches: (text) => app.words.test(text) && app.verbs.test(text) && !(app.skip?.test(text)) })),
];

export function matchSkill(text) {
  return SKILLS.find((s) => s.matches(String(text ?? '')));
}

const STATES = 'Active|Paused|Pausing|Resuming|Suspended|Provisioning|Failed|Deleting|Updating|Scaling|Succeeded|Running|Stopped|Deprovisioning';

// Azure resource types the "open an Azure resource" sub-skill knows. label is the text in the portal's Type column.
export const AZURE_RESOURCES = [
  { id: 'fabric-capacity', type: 'Microsoft.Fabric/capacities', label: 'Fabric capacity', words: /\bfabric\s+capacit/i },
  { id: 'vm', type: 'Microsoft.Compute/virtualMachines', label: 'Virtual machine', words: /\b(virtual machines?|vms?)\b/i },
  { id: 'storage', type: 'Microsoft.Storage/storageAccounts', label: 'Storage account', words: /\bstorage accounts?\b/i },
  { id: 'sql-server', type: 'Microsoft.Sql/servers', label: 'SQL server', words: /\bsql servers?\b/i },
  { id: 'sql-db', type: 'Microsoft.Sql/servers/databases', label: 'SQL database', words: /\bsql (database|db)s?\b/i },
  { id: 'app-service', type: 'Microsoft.Web/sites', label: 'App Service', words: /\b(app services?|web apps?|function apps?)\b/i },
  { id: 'key-vault', type: 'Microsoft.KeyVault/vaults', label: 'Key vault', words: /\bkey ?vaults?\b/i },
  { id: 'aks', type: 'Microsoft.ContainerService/managedClusters', label: 'Kubernetes service', words: /\b(aks|kubernetes)\b/i },
  { id: 'resource-group', type: 'Microsoft.Resources/resourceGroups', label: 'Resource group', words: /\bresource groups?\b/i },
  { id: 'synapse', type: 'Microsoft.Synapse/workspaces', label: 'Synapse workspace', words: /\bsynapse\b/i },
  { id: 'data-factory', type: 'Microsoft.DataFactory/factories', label: 'Data factory', words: /\bdata factor(y|ies)\b/i },
  { id: 'openai', type: 'Microsoft.CognitiveServices/accounts', label: 'Azure AI services', words: /\b(openai|cognitive services|ai services|ai foundry)\b/i },
];

/** Picks the Azure resource type a request is about: a known name, or a literal "Microsoft.X/y" type. */
export function findAzureResource(text) {
  const t = String(text ?? '');
  const known = AZURE_RESOURCES.find((r) => r.words.test(t));
  if (known) return known;
  const raw = t.match(/\bMicrosoft\.[A-Za-z]+\/[A-Za-z]+(?:\/[A-Za-z]+)?/);
  return raw ? { id: 'custom', type: raw[0], label: raw[0], words: null } : null;
}

export const azureBrowseUrl = (type) => `https://${AZURE_PORTAL}/#view/HubsExtension/BrowseResource/resourceType/${encodeURIComponent(type)}`;

/** Names of resources in a portal browse list: the name sits just before the type column (display label or raw type). */
export function resourceNames(text, resource, elements = []) {
  const typeCol = new RegExp(`^(${[resource?.label, resource?.type].filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`, 'i');
  const links = new Set(elements.filter((e) => e.role === 'link' || e.role === 'button').map((e) => String(e.name ?? '').trim()));
  // Azure resource links carry "Microsoft.X/type/name" in their address, which names the resource even when the text layout is unusual.
  const byLink = [];
  for (const e of elements) {
    const m = String(e.resource ?? '').match(/^([^/]+\/[^/]+)\/([^/]+)/);
    const nm = String(e.name ?? '').trim();
    if (m && m[1].toLowerCase() === String(resource?.type ?? '').toLowerCase() && nm && !byLink.includes(nm)) byLink.push(nm);
  }
  if (byLink.length) return byLink;
  // The page text arrives with all whitespace collapsed, so match each link name against the flat text: a resource name is followed closely by its type label.
  const flat = String(text ?? '').replace(/\s+/g, ' ');
  const label = new RegExp(`(${[resource?.label, resource?.type].filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'i');
  const flatNames = [];
  const linkOnly = elements.filter((e) => e.role === 'link').map((e) => String(e.name ?? '').trim());
  for (const n of new Set(linkOnly)) {
    if (n.length < 3 || label.test(n)) continue;
    for (let at = flat.indexOf(n); at >= 0; at = flat.indexOf(n, at + n.length)) {
      const after = flat.slice(at + n.length, at + n.length + 50);
      const before = flat.slice(Math.max(0, at - 25), at);
      if (new RegExp(`^.{0,20}?${label.source}`, 'i').test(after) && !label.test(before) && !flatNames.includes(n)) flatNames.push(n);
    }
  }
  if (flatNames.length) return flatNames;
  const lines = String(text ?? '').split(/\n|\t/).map((l) => l.trim());
  const names = [];
  lines.forEach((l, i) => {
    if (!typeCol.test(l)) return;
    // Row menus ("...", "More actions") can sit between the name and the type, so look back a few lines for a real link name.
    const back = lines.slice(Math.max(0, i - 6), i).reverse().filter((x) => x.length > 3 && !typeCol.test(x));
    const pick = back.find((x) => links.has(x)) ?? (links.size ? null : back[0]);
    if (pick && !names.includes(pick)) names.push(pick);
  });
  return names;
}

/** Reads the capacity state from an overview page: the "State" field first, then which action buttons exist. */
export function capacityState(snap) {
  const text = String(snap?.text ?? '');
  const m = text.match(new RegExp(`\\b(?:State|Status)\\s*[:\\n\\t ]\\s*(${STATES})\\b`, 'i'));
  if (m) return m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
  const names = (snap?.elements ?? []).map((e) => String(e.name ?? '').trim().toLowerCase());
  if (names.some((n) => n === 'resume' || n === 'resume capacity')) return 'Paused';
  if (names.some((n) => n === 'pause' || n === 'pause capacity')) return 'Active';
  return null;
}

/** Root cause and remediation for a capacity state. resumable means the agent may offer to click Resume. */
export function capacityDiagnosis(state, name) {
  const n = name ? `"${name}"` : 'The capacity';
  switch (state) {
    case 'Paused':
      return {
        resumable: true,
        rca: `${n} is paused, so every Fabric workspace on it is unavailable. Items fail to open or refresh, and Power BI reports and pipelines stop. That is the root cause.`,
        steps: ['Resume the capacity (Overview, then Resume). I can do that for you now.', 'Then wait a minute and reload the workspace.', 'To avoid it happening again, check for an automation or schedule that pauses it, and the budget alerts.'],
      };
    case 'Pausing':
    case 'Suspended':
      return {
        resumable: false,
        rca: `${n} is ${state.toLowerCase()}. ${state === 'Suspended' ? 'Azure suspends capacities for billing or subscription problems.' : 'It is in the middle of pausing.'}`,
        steps: state === 'Suspended' ? ['Check the subscription status and payment method in Cost Management.', 'Fix the billing issue, then resume the capacity.', 'Contact Azure support if the subscription is active.'] : ['Wait for the pause to finish, then resume it.'],
      };
    case 'Resuming':
    case 'Provisioning':
    case 'Updating':
    case 'Scaling':
      return { resumable: false, rca: `${n} is still ${state.toLowerCase()}, so workspaces can be unavailable for a few minutes.`, steps: ['Wait a few minutes and reload the workspace.', 'If it stays in this state for more than 15 minutes, check the Activity log for failures.'] };
    case 'Failed':
    case 'Deleting':
      return { resumable: false, rca: `${n} is in the ${state} state. That is an Azure-side problem and the workspace cannot run on it.`, steps: ['Open the Activity log on the capacity and read the failed operation.', 'Retry the operation or recreate the capacity.', 'Open an Azure support request if it keeps failing.'] };
    case 'Active':
    case 'Succeeded':
    case 'Running':
      return {
        resumable: false,
        rca: `${n} is active, so a paused capacity is not the cause.`,
        steps: ['Check that the workspace is assigned to this capacity (Workspace settings, then License info).', 'Open the Fabric Capacity Metrics app and look for throttling or overload.', 'Check that you are listed as a capacity admin and that the SKU region matches.', 'If usage is high, scale up the SKU.'],
      };
    default:
      return { resumable: false, rca: `I could not read the state of ${n}.`, steps: ['Open the capacity Overview page and check the State field.'] };
  }
}
