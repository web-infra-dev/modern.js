export default function AccountPage() {
  return (
    <>
      <h1>Account settings</h1>
      {process.env.NODE_ENV === 'development' && (
        <a
          id="account-help"
          href={`${process.env.ASSET_PREFIX}/static/account-help.txt`}
        >
          Account help
        </a>
      )}
    </>
  );
}
