import {describe,expect,it} from 'vitest';
import {publicationNotice} from '../../apps/web/src/features/build/import-handoff';

describe('Build persistence notices',()=>{
  it('does not claim storage for an unrecognised client and gives a recovery step',()=>{
    expect(publicationNotice({status:'view-only',reason:'unknown-client',buildSaved:false},'en')).toContain('Gear and build were not saved');
    expect(publicationNotice({status:'view-only',reason:'unknown-client',buildSaved:false},'ru')).toContain('Обновите приложение');
  });
  it('separates stored gear from an unfinished build recording',()=>{
    expect(publicationNotice({status:'ranked',reason:null,buildSaved:false},'en')).toContain('Stop capture');
    expect(publicationNotice({status:'ranked',reason:null,buildSaved:true},'en')).toContain('Build card saved');
    expect(publicationNotice(undefined,'en')).toBe('');
  });
});
