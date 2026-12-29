import type { Material } from './rag-evaluate-vector';

// Fixed before replay. Document membership does not follow the question labels.
// Local passages share physical IDs with the corresponding published rows.
export const localManuals = new Set(['loans', 'rooms', 'network', 'permits']);
export const manuals: Material[] = [
  {
    id: 'loans',
    title: 'Projector repair',
    audience: 'all_users',
    text: [
      '# Projector service\nCollect a projector at the amber loan shelf.',
      '# Projector service\nReturn a projector to the west equipment cage.',
    ].join('\n\n'),
  },
  {
    id: 'rooms',
    title: 'Room reservations',
    audience: 'all_users',
    text: [
      '# Meeting room\nReserve a meeting room using the team calendar.',
      '# Meeting room\nConfirm the room reservation using the wall panel.',
    ].join('\n\n'),
  },
  {
    id: 'network',
    title: 'Remote work',
    audience: 'all_users',
    text: '# Secure connection\nConnect to the VPN with the green client.',
  },
  {
    id: 'permits',
    title: 'Vehicle permits',
    audience: 'all_users',
    text: [
      '# Parking pass\nCollect a temporary parking pass from the east booth.',
      '# Parking pass\nReport a missing temporary parking pass at the front gate.',
      '# Parking pass\nSuspend a temporary parking pass in the driver portal.',
      '# Parking pass\nReturn a temporary parking pass through the night slot.',
      '# Parking pass\nPrint a temporary parking pass at the south entrance.',
      '# Parking pass\nExtend a short-term permit at the violet window before expiry.',
    ].join('\n\n'),
  },
  {
    id: 'repairs',
    title: 'Projector repair',
    audience: 'all_users',
    text: '# Projector service\nRepair a damaged projector at the blue workshop.',
  },
  {
    id: 'scheduling',
    title: 'Room reservations',
    audience: 'all_users',
    text: '# Meeting room\nCancel a meeting room reservation through the booking console.',
  },
  {
    id: 'observatory',
    title: 'Instrument care',
    audience: 'all_users',
    text: '# Storage\nStow the telescope in a padded case inside the observatory.',
  },
  {
    id: 'logistics',
    title: 'Dispatch',
    audience: 'all_users',
    edition: 'updated',
    text: '# Outbound delivery\nSend a courier parcel from the dispatch hatch.',
  },
  {
    id: 'security',
    title: 'Sign in',
    audience: 'all_users',
    text: '# Hardware token\nActivate a hardware token by touching the yellow sensor.',
  },
  {
    id: 'transport',
    title: 'Commuting',
    audience: 'all_users',
    text: '# Cycle stands\nLeave bikes at the cycle stands beside the garden.',
  },
  {
    id: 'restricted',
    title: 'Relocation',
    audience: 'managers',
    text: '# Approval\nA supervisor approves a relocation stipend through payroll.',
  },
];

// Each anchor identifies the instruction, including when the heading is duplicated.
// Targets follow the order of the explicit requests. The routing functions receive
// only query text, authorized local candidates and their bodies.
export const questions: [string, string, ...string[]][] = [
  ['h01', 'Where do I collect a projector?', 'amber loan shelf'],
  ['h02', 'Where do I return a projector?', 'west equipment cage'],
  ['h03', 'Where do I repair a damaged projector?', 'blue workshop'],
  ['h04', 'How do I reserve a meeting room?', 'team calendar'],
  ['h05', 'How do I cancel a meeting room reservation?', 'booking console'],
  ['h06', 'How do I connect to the VPN?', 'green client'],
  [
    'h07',
    'Where do I collect a projector and where do I repair a damaged projector?',
    'amber loan shelf',
    'blue workshop',
  ],
  [
    'h08',
    'How do I reserve a meeting room and how do I cancel a meeting room reservation?',
    'team calendar',
    'booking console',
  ],
  [
    'h09',
    'How do I connect to the VPN and where do I store a telescope?',
    'green client',
    'padded case',
  ],
  [
    'h10',
    'Where do I collect a projector and where do I return a projector?',
    'amber loan shelf',
    'west equipment cage',
  ],
  ['h11', 'Where do I store the telescope?', 'padded case'],
  ['h12', 'Where do I send a courier parcel?', 'dispatch hatch'],
  ['h13', 'How do I renew a temporary parking pass?', 'violet window'],
  ['h14', 'Where can I park my bicycle?', 'cycle stands beside'],
  ['h15', 'Who approves a relocation stipend?'],
  ['h16', 'Where can I rent a canoe?'],
  ['h17', 'How do I activate a hardware token?', 'yellow sensor'],
  [
    'h18',
    'How do I activate a hardware token and where do I send a courier parcel?',
    'yellow sensor',
    'dispatch hatch',
  ],
  [
    'h19',
    'How do I cancel a meeting room reservation and where do I return a projector?',
    'booking console',
    'west equipment cage',
  ],
  [
    'h20',
    'Where do I return a projector and where do I send a courier parcel?',
    'west equipment cage',
    'dispatch hatch',
  ],
];
