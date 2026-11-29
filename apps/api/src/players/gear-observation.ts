import type {GearWrite,StoredGear} from './player-store.repository';

type GearFields=Omit<StoredGear,'id'>;

/** Stable final tie order, independent of query plans, heap order and allocated UUIDs. */
export function compareGearOrder(a:Pick<StoredGear,'slot'|'fingerprint'>,b:Pick<StoredGear,'slot'|'fingerprint'>) {
  return a.slot<b.slot?-1:a.slot>b.slot?1:a.fingerprint<b.fingerprint?-1:a.fingerprint>b.fingerprint?1:0;
}

/** Shared by the DB writer and the import planner; dates and missing click counts follow the same rules. */
export function gearObservation(write:GearWrite,existing:null):GearFields;
export function gearObservation(write:GearWrite,existing:StoredGear):Partial<GearFields>;
export function gearObservation(write:GearWrite,existing:StoredGear|null):Partial<GearFields> {
  const {seenAt,lastSeenAt,equipped,augmentCount,...fields}=write;
  if(!existing)return {...fields,augmentCount,equipped,firstSeenAt:seenAt,lastSeenAt};
  const newer=lastSeenAt>=existing.lastSeenAt;
  return {
    ...(newer?{...fields,...(augmentCount===null?{}:{augmentCount})}:{}),
    ...(equipped?{equipped:true}:{}),
    firstSeenAt:seenAt<existing.firstSeenAt?seenAt:existing.firstSeenAt,
    lastSeenAt:lastSeenAt>existing.lastSeenAt?lastSeenAt:existing.lastSeenAt,
  };
}
