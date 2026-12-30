-- Account category with a WebmailHR password; external application identity is not linked.
alter table users drop constraint if exists users_auth_kind_check;
alter table users add constraint users_auth_kind_check
  check (auth_kind in ('local','staff','ednevnik','formapoint','mojfilm','niksxp'));
alter table users drop constraint if exists users_auth_identity;
alter table users add constraint users_auth_identity check (
  (auth_kind in ('local','staff') and source_project is null and source_user_id is null)
  or (auth_kind in ('mojfilm','niksxp') and source_project is null and source_user_id is null and source_email is null and password is not null)
  or (auth_kind='ednevnik' and source_project is not null and source_user_id is not null and password is null)
  or (auth_kind='formapoint' and (
    (source_project is not null and source_user_id is not null)
    or (source_project is null and source_user_id is null and source_email is null and password is not null)
  ))
);
