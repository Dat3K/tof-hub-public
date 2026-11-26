import {generatePageMetadata} from '@/lib/seo/server';
import { ProjectsView } from './projects-view';

export async function generateMetadata() { return generatePageMetadata('/projects/'); }

export default function ProjectsPage() {
  return <ProjectsView />;
}
