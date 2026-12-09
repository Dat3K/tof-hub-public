import {localeText} from '@/lib/i18n/text';
import type {BuildLocale} from './types';
import type {BuildCapture,PlayerServerRefusal,BuildImportPublication} from '@tof-hub/contracts';

/** The server's answer to `POST /api/v1/build/import`: the decrypted, signed card and what the site did not store. */
export interface BuildImportResult {
  data:BuildCapture;
  inventory?:BuildCapture['inventory'];
  source:{digest:string;signature?:string};
  serverRefusal?:PlayerServerRefusal;
  outdatedExporter?:string;
  publication?:BuildImportPublication;
}
export type BuildImportPage='gacha'|'mmo';

/** MMO (Warp) characters have their own Build page and card model. */
export function buildImportPage(result:BuildImportResult):BuildImportPage {return result.data.mmo?'mmo':'gacha';}

/**
 * A `.tofbuild` imported on the other Build page (Gacha ↔ MMO): its server result moves to the right page through this
 * tab's session storage, so the file is not sent twice. The right page finishes the import once on arrival.
 */
const HANDOFF_KEY='tof-hub:build-import-handoff';
export const BUILD_IMPORT_ROUTES:Record<BuildImportPage,string>={gacha:'/tools/build/',mmo:'/tools/build/mmo/'};

export function stashBuildImport(result:BuildImportResult):boolean {
  try {sessionStorage.setItem(HANDOFF_KEY,JSON.stringify(result));return true;}catch {return false;}
}
export function takeBuildImport(page:BuildImportPage):BuildImportResult|null {
  try {
    const raw=sessionStorage.getItem(HANDOFF_KEY);if(!raw)return null;
    const result=JSON.parse(raw) as BuildImportResult;
    if(!result?.data?.capture||buildImportPage(result)!==page)return null;
    sessionStorage.removeItem(HANDOFF_KEY);
    return result;
  } catch {return null;}
}

/** A successful file decode is not a successful ranking write. */
export function publicationNotice(publication:BuildImportResult['publication'],locale:BuildLocale):string {
  if(!publication)return '';
  const t=localeText(locale);
  if(publication.status==='ranked')return publication.buildSaved
    ?t(' Gear saved to the ranking. Build card saved.', ' Гир сохранён в рейтинг. Карточка билда сохранена.')
    :t(' Gear saved to the ranking. The build card was not saved because capture is still running or was interrupted. Stop capture and export again.', ' Гир сохранён в рейтинг. Карточка билда не сохранена: сбор ещё идёт или был прерван. Остановите сбор и экспортируйте файл заново.');
  if(publication.status==='pioneer')return t(' Gear saved to the separate Pioneer ranking.', ' Гир сохранён в отдельный рейтинг Pioneer.');
  if(publication.status==='profile-only')return t(' Player data saved. Gear and build card were not saved to the ranking.', ' Данные игрока сохранены. Гир и карточка билда не сохранены в рейтинг.');
  if(publication.reason==='unknown-client')return t(' View only: the game client could not be identified. Gear and build were not saved. Update the capture app and capture again.', ' Только просмотр: не удалось определить игровой клиент. Гир и билд не сохранены. Обновите приложение захвата и снимите данные заново.');
  if(publication.reason==='conflicting-client')return t(' View only: game installation settings disagree. Gear and build were not saved. Check the selected client and capture again.', ' Только просмотр: настройки установки игры противоречат друг другу. Гир и билд не сохранены. Проверьте выбранный клиент и снимите данные заново.');
  if(publication.reason==='test-client')return t(' View only: this test client cannot enter the live ranking. Gear and build were not saved.', ' Только просмотр: этот тестовый клиент не допускается в Live-рейтинг. Гир и билд не сохранены.');
  return '';
}
