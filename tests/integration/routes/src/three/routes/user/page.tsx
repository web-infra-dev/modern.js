import { Link } from '@modern-js/runtime/router';
import styles from './page.module.css';

export default function Page() {
  return (
    <div className={styles.page} data-testid="user-home">
      user page
      <Link to="/user/profile">Open profile</Link>
    </div>
  );
}
