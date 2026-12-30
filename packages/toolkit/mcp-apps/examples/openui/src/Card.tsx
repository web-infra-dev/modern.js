import { Renderer } from '@openuidev/react-lang';
import { library } from '../shared/product';

export default function Card({ ui }: { ui: string }) {
  return <Renderer library={library} response={ui} isStreaming={false} />;
}
