import { Renderer } from '@openuidev/react-lang';
import { library } from '../../shared/product';

export default function ProductCard({ ui }: { ui: string }) {
  return <Renderer library={library} response={ui} isStreaming={false} />;
}
