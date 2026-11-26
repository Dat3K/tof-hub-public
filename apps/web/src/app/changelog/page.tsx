import {generatePageMetadata} from '@/lib/seo/server';
import { ChangelogView } from './changelog-view';

export async function generateMetadata() { return generatePageMetadata('/changelog/'); }

export default function ChangelogPage() {
  return <ChangelogView />;
}
