import {generatePageMetadata} from '@/lib/seo/server';
import { PrivacyView } from './privacy-view';

export async function generateMetadata() { return generatePageMetadata('/privacy/'); }

export default function PrivacyPage() {
  return <PrivacyView />;
}
