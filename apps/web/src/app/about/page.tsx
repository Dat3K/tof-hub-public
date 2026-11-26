import {generatePageMetadata} from '@/lib/seo/server';
import { AboutView } from './about-view';

export async function generateMetadata() { return generatePageMetadata('/about/'); }

export default function AboutPage() {
  return <AboutView />;
}
