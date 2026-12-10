import {describe,expect,it} from 'vitest';
import {publicationNotice} from '../../apps/web/src/features/build/import-handoff';

describe('Build persistence notices',()=>{
  it('does not claim storage for an unrecognised client and gives a recovery step',()=>{
    expect(publicationNotice({status:'view-only',reason:'unknown-client',buildSaved:false},'en')).toContain('Gear and build were not saved');
    expect(publicationNotice({status:'view-only',reason:'unknown-client',buildSaved:false},'ru')).toContain('Обновите приложение');
  });
  it('reports missing cards without telling users to stop recording',()=>{
    expect(publicationNotice({status:'ranked',reason:null,buildSaved:false},'en')).toContain('This file did not produce');
    expect(publicationNotice({status:'ranked',reason:null,buildSaved:true},'en')).toContain('Build card saved');
    expect(publicationNotice({status:'ranked',reason:null,buildSaved:false},'en')).not.toContain('Stop capture');
    expect(publicationNotice(undefined,'en')).toBe('');
  });
});
