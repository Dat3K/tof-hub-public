import {generatePageMetadata} from '@/lib/seo/server';
import { ContributeView } from './contribute-view';

export async function generateMetadata() { return generatePageMetadata('/contribute/'); }

export default function ContributePage() {
  return <ContributeView />;
}
