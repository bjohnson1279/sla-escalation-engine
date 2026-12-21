import type { BusinessCalendar, SlaPolicyConfig } from './types.js';

export const US_EASTERN_STANDARD_CALENDAR: BusinessCalendar = {
  id: 'us-eastern-m-f-9-to-5',
  name: 'US Eastern Standard Business Hours (Mon-Fri 09:00-17:00)',
  timezone: 'America/New_York',
  weeklyWindows: {
    MON: [{ start: '09:00', end: '17:00' }],
    TUE: [{ start: '09:00', end: '17:00' }],
    WED: [{ start: '09:00', end: '17:00' }],
    THU: [{ start: '09:00', end: '17:00' }],
    FRI: [{ start: '09:00', end: '17:00' }],
  },
  holidays: [
    '2025-01-01',
    '2025-01-20',
    '2025-05-26',
    '2025-07-04',
    '2025-09-01',
    '2025-11-27',
    '2025-11-28',
    '2025-12-25',
    '2026-01-01',
    '2026-07-03',
    '2026-11-26',
    '2026-12-25',
  ],
  blackoutDates: [],
};

export const GLOBAL_24X7_CALENDAR: BusinessCalendar = {
  id: 'global-24x7-utc',
  name: 'Global 24x7 Continuous Operations (UTC)',
  timezone: 'UTC',
  weeklyWindows: {
    MON: [{ start: '00:00', end: '24:00' }],
    TUE: [{ start: '00:00', end: '24:00' }],
    WED: [{ start: '00:00', end: '24:00' }],
    THU: [{ start: '00:00', end: '24:00' }],
    FRI: [{ start: '00:00', end: '24:00' }],
    SAT: [{ start: '00:00', end: '24:00' }],
    SUN: [{ start: '00:00', end: '24:00' }],
  },
  holidays: [],
  blackoutDates: [],
};

export const UK_LONDON_BUSINESS_CALENDAR: BusinessCalendar = {
  id: 'uk-london-m-f-830-to-1730',
  name: 'UK London Business Hours (Mon-Fri 08:30-17:30)',
  timezone: 'Europe/London',
  weeklyWindows: {
    MON: [{ start: '08:30', end: '17:30' }],
    TUE: [{ start: '08:30', end: '17:30' }],
    WED: [{ start: '08:30', end: '17:30' }],
    THU: [{ start: '08:30', end: '17:30' }],
    FRI: [{ start: '08:30', end: '17:30' }],
  },
  holidays: [
    '2025-01-01',
    '2025-04-18',
    '2025-04-21',
    '2025-05-05',
    '2025-05-26',
    '2025-08-25',
    '2025-12-25',
    '2025-12-26',
  ],
  blackoutDates: [],
};

export const STANDARD_US_BUSINESS_POLICY: SlaPolicyConfig = {
  id: 'standard-us-business',
  version: '2025.1',
  name: 'Standard US Business-Hours SLA (Illustrative)',
  description:
    'Illustrative engineering model for standard support queues operating Mon-Fri 09:00-17:00 America/New_York.',
  calendar: US_EASTERN_STANDARD_CALENDAR,
  pauseReasons: ['WAITING_ON_CUSTOMER', 'PENDING_VENDOR', 'PENDING_CHANGE_WINDOW'],
  milestones: [
    {
      id: 'fr-warn-60',
      name: 'First Response Warning (1h)',
      metric: 'FIRST_RESPONSE',
      severity: 'WARNING',
      thresholdBusinessMinutes: 60,
      escalationTier: 1,
      notifyTarget: 'support-tier-1-lead',
    },
    {
      id: 'fr-breach-120',
      name: 'First Response Breach (2h)',
      metric: 'FIRST_RESPONSE',
      severity: 'BREACH',
      thresholdBusinessMinutes: 120,
      escalationTier: 2,
      notifyTarget: 'support-duty-manager',
    },
    {
      id: 'res-warn-360',
      name: 'Resolution Warning (6h)',
      metric: 'RESOLUTION',
      severity: 'WARNING',
      thresholdBusinessMinutes: 360,
      escalationTier: 1,
      notifyTarget: 'support-tier-2-queue',
    },
    {
      id: 'res-breach-480',
      name: 'Resolution Breach (8h / 1 Business Day)',
      metric: 'RESOLUTION',
      severity: 'BREACH',
      thresholdBusinessMinutes: 480,
      escalationTier: 3,
      notifyTarget: 'support-director-escalation',
    },
  ],
};

export const ENTERPRISE_24X7_CRITICAL_POLICY: SlaPolicyConfig = {
  id: 'enterprise-24x7-critical',
  version: '2025.1',
  name: 'Enterprise 24x7 Critical Incident SLA (Illustrative)',
  description:
    'Illustrative engineering model for 24x7 critical incident response with tight multi-tier escalation thresholds.',
  calendar: GLOBAL_24X7_CALENDAR,
  pauseReasons: ['WAITING_ON_CUSTOMER', 'PENDING_VENDOR'],
  milestones: [
    {
      id: 'crit-fr-warn-15',
      name: 'Critical First Response Warning (15m)',
      metric: 'FIRST_RESPONSE',
      severity: 'WARNING',
      thresholdBusinessMinutes: 15,
      escalationTier: 1,
      notifyTarget: 'oncall-primary',
    },
    {
      id: 'crit-fr-breach-30',
      name: 'Critical First Response Breach (30m)',
      metric: 'FIRST_RESPONSE',
      severity: 'BREACH',
      thresholdBusinessMinutes: 30,
      escalationTier: 2,
      notifyTarget: 'oncall-secondary',
    },
    {
      id: 'crit-res-warn-180',
      name: 'Critical Resolution Warning (3h)',
      metric: 'RESOLUTION',
      severity: 'WARNING',
      thresholdBusinessMinutes: 180,
      escalationTier: 2,
      notifyTarget: 'incident-commander',
    },
    {
      id: 'crit-res-breach-240',
      name: 'Critical Resolution Breach (4h)',
      metric: 'RESOLUTION',
      severity: 'BREACH',
      thresholdBusinessMinutes: 240,
      escalationTier: 3,
      notifyTarget: 'vp-engineering-paging',
    },
  ],
};

export const EU_LONDON_BUSINESS_POLICY: SlaPolicyConfig = {
  id: 'eu-london-business',
  version: '2025.1',
  name: 'EU/UK London Business-Hours SLA (Illustrative)',
  description:
    'Illustrative engineering model for EMEA support queues operating Mon-Fri 08:30-17:30 Europe/London.',
  calendar: UK_LONDON_BUSINESS_CALENDAR,
  pauseReasons: ['WAITING_ON_CUSTOMER', 'PENDING_VENDOR'],
  milestones: [
    {
      id: 'uk-fr-warn-90',
      name: 'EMEA First Response Warning (1.5h)',
      metric: 'FIRST_RESPONSE',
      severity: 'WARNING',
      thresholdBusinessMinutes: 90,
      escalationTier: 1,
      notifyTarget: 'emea-tier-1-lead',
    },
    {
      id: 'uk-fr-breach-180',
      name: 'EMEA First Response Breach (3h)',
      metric: 'FIRST_RESPONSE',
      severity: 'BREACH',
      thresholdBusinessMinutes: 180,
      escalationTier: 2,
      notifyTarget: 'emea-duty-manager',
    },
    {
      id: 'uk-res-warn-420',
      name: 'EMEA Resolution Warning (7h)',
      metric: 'RESOLUTION',
      severity: 'WARNING',
      thresholdBusinessMinutes: 420,
      escalationTier: 2,
      notifyTarget: 'emea-tier-2-queue',
    },
    {
      id: 'uk-res-breach-540',
      name: 'EMEA Resolution Breach (9h / 1 Business Day)',
      metric: 'RESOLUTION',
      severity: 'BREACH',
      thresholdBusinessMinutes: 540,
      escalationTier: 3,
      notifyTarget: 'emea-support-director',
    },
  ],
};

export const DEFAULT_POLICIES: readonly SlaPolicyConfig[] = [
  STANDARD_US_BUSINESS_POLICY,
  ENTERPRISE_24X7_CRITICAL_POLICY,
  EU_LONDON_BUSINESS_POLICY,
];

export function getDefaultPolicyById(policyId: string): SlaPolicyConfig | undefined {
  return DEFAULT_POLICIES.find((policy) => policy.id === policyId);
}
