import styles from './ThemeDiagram.module.scss';

export interface ThemeDiagramProps {
  light: string;
  dark: string;
  alt: string;
}

export default function ThemeDiagram({ light, dark, alt }: ThemeDiagramProps) {
  return (
    <div className={styles.wrap}>
      <img className={styles.lightImg} src={light} alt={alt} />
      <img className={styles.darkImg} src={dark} alt={alt} />
    </div>
  );
}
