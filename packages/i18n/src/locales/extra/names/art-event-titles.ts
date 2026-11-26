import type { Locale } from '../../../constants';

// Editorial titles based on the Milestone event textures. See docs/info/arts/discovery-history.md.
const locales = ['ru', 'de', 'es', 'fr', 'id', 'ja', 'ko', 'pt', 'th', 'zh-CN'] as const satisfies readonly Locale[];
const rows = [
  ['Spring Invitation', 'Весеннее приглашение', 'Frühlingseinladung', 'Invitación de primavera', 'Invitation du printemps', 'Undangan Musim Semi', '春の招待', '봄의 초대', 'Convite de primavera', 'คำเชิญฤดูใบไม้ผลิ', '新春邀约'],
  ['Everland VIP Invitation', 'VIP-приглашение в Эверленд', 'VIP-Einladung nach Ewigland', 'Invitación VIP a Tierra Eterna', 'Invitation VIP à l’Île éternelle', 'Undangan VIP Everland', 'アエテルナ島VIP招待', '이터널섬 VIP 초대', 'Convite VIP para Terra Eterna', 'คำเชิญ VIP เอเวอร์แลนด์', '永恒岛贵宾邀请'],
] as const;

export const artEventTitles: Partial<Record<Locale, Readonly<Record<string, string>>>> = Object.fromEntries(
  locales.map((locale, index) => [locale, Object.fromEntries(rows.map(row => [row[0], row[index + 1]]))]),
);
