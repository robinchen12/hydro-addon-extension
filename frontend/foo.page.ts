import { $, addPage, NamedPage, UserSelectAutoComplete, AssignSelectAutoComplete, Notification, delay, i18n, url, request, ConfirmDialog, tpl } from '@hydrooj/ui-default'

addPage(new NamedPage(['manage_unamechange'], () => {
    UserSelectAutoComplete.getOrConstruct($('[name="uidOrName"]'), {
        clearDefaultValue: false,
    });
}));

addPage(new NamedPage(['domain_bulk_message'], () => {
    AssignSelectAutoComplete.getOrConstruct($('[name="recipients"]'), {
        multi: true
    });
}));

addPage(new NamedPage('manage_messages', () => {
  $(document).on('click', '[name="operation"][value="delete"]', async (ev) => {
    ev.preventDefault();
    const message = '确认删除此消息吗？删除后将无法恢复。';
    const action = await new ConfirmDialog({
        $body: tpl`
            <div class="typo">
                <p>${i18n(message)}</p>
            </div>`,
    }).open();
    if (action !== 'yes') return;

    const $form = $(ev.currentTarget).closest('form'); 
    try {
        const res = await request.post('', {
          operation: 'delete',
          id: $form.find('[name="id"]').val(),
        });
      if (res.success) {
        Notification.success(i18n('删除消息成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
        Notification.error(e.message);
    }
  });
}));

addPage (new NamedPage('domain_import', () => {
  async function post(draft) {
    try {
      const res = await request.post('', {
        users: $('[name="users"]').val(),
        draft,
      });
      if (!draft) {
        Notification.success(i18n('Updated {0} user records.', res.users.length));
        await delay(2000);
        window.location.reload();
      } else {
        $('[name="messages"]').text(res.messages.join('\n'));
      }
    } catch (e) {
      Notification.error(e.message);
    }
  }

  $('[name="preview"]').on('click', () => post(true));
  $('[name="submit"]').on('click', () => post(false));
}));

addPage(new NamedPage('manage_user_edit', () => {
  $(document).on('click', '[name="operation"][value="ban"]', async (ev) => {
    ev.preventDefault();
    const $form = $(ev.currentTarget).closest('form'); 
    const uname = $form.find('[name="uname"]').val();
    const message = `确定要封禁用户 ${uname} ？`;
    const action = await new ConfirmDialog({
        $body: tpl`
            <div class="typo">
                <p>${i18n(message)}</p>
            </div>`,
    }).open();
    if (action !== 'yes') return;

    try {
        const res = await request.post('', {
          operation: 'ban',
          uid: $form.find('[name="uid"]').val(),
        });
      if (res.success) {
        Notification.success(i18n('封禁成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
        Notification.error(e.message);
    }
  });

  $(document).on('click', '[name="operation"][value="unban"]', async (ev) => {
    ev.preventDefault();
    const $form = $(ev.currentTarget).closest('form'); 
    const uname = $form.find('[name="uname"]').val();
    const message = `确定要解禁用户 ${uname} ？`;
    const action = await new ConfirmDialog({
        $body: tpl`
            <div class="typo">
                <p>${i18n(message)}</p>
            </div>`,
    }).open();
    if (action !== 'yes') return;

    try {
        const res = await request.post('', {
          operation: 'unban',
          uid: $form.find('[name="uid"]').val(),
        });
      if (res.success) {
        Notification.success(i18n('解禁成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
        Notification.error(e.message);
    }
  });

  $(document).on('click', '[name="operation"][value="logout"]', async (ev) => {
    ev.preventDefault();
    const $form = $(ev.currentTarget).closest('form'); 
    const uname = $form.find('[name="uname"]').val();
    const message = `确定要强制登出用户 ${uname} ？`;
    const action = await new ConfirmDialog({
        $body: tpl`
            <div class="typo">
                <p>${i18n(message)}</p>
            </div>`,
    }).open();
    if (action !== 'yes') return;

    try {
        const res = await request.post('', {
          operation: 'logout',
          uid: $form.find('[name="uid"]').val(),
        });
      if (res.success) {
        Notification.success(i18n('强制登出成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
        Notification.error(e.message);
    }
  });

  $(document).on('click', '[name="operation"][value="set_info"]', async (ev) => {
    ev.preventDefault();
    const $form = $(ev.currentTarget).closest('form'); 
    try {
        const res = await request.post('', {
          operation: 'set_info',
          uid: $form.find('[name="uid"]').val(),
          phone: $form.find('[name="phone"]').val(),
          mail: $form.find('[name="mail"]').val(),
        });
      if (res.success) {
        Notification.success(i18n('修改信息成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
        Notification.error(e.message);
    }
  });

  $(document).on('click', '[name="operation"][value="set_displayname"]', async (ev) => {
    ev.preventDefault();
    const $form = $(ev.currentTarget).closest('form'); 
    try {
        const res = await request.post('', {
          operation: 'set_displayname',
          uid: $form.find('[name="uid"]').val(),
          displayName: $form.find('[name="displayName"]').val(),
        });
      if (res.success) {
        Notification.success(i18n('修改显示名成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
        Notification.error(e.message);
    }
  });

  $(document).on('click', '[type="submit"]', async (ev) => {
    ev.preventDefault();
    const $button = $(ev.currentTarget);
    if ($button.attr('name') === 'operation' && $button.attr('value')) {
      return;
    }
    const $form = $button.closest('form');
    const formData = $form.serializeArray();
    const requestData: any = {
        operation: '',
    };

    formData.forEach((item) => {
      if (item.name !== 'operation') {
        requestData[item.name] = item.value;
      }
    });

    try {
      const res = await request.post('', requestData);
      if (res.success) {
        Notification.success(i18n('修改成功'));
        await delay(1000);
        window.location.reload();
      }
    } catch (e) {
      Notification.error(e.message);
    }
  });

}));

addPage (new NamedPage('manage_unamechange', () => {
  $(document).on('click', '[type="submit"]', async (ev) => {
    ev.preventDefault();

    const $form = $(ev.currentTarget).closest('form');
    const operation = $(ev.currentTarget).attr('value');
    try {
      const res = await request.post('', {
        operation: operation,
        uidOrName: $form.find('[name="uidOrName"]').val(),
        newUname: $form.find('[name="newUname"]').val(),
      });
      if (res.url) {
        Notification.success(i18n('修改用户名成功'));
        await delay(1000);
        window.location.href = res.url;
      }
    } catch (e) {
      Notification.error(e.message);
    }
  });
}));


addPage (new NamedPage('domain_bulk_message', () => {
  $(document).on('click', '[type="submit"]', async (ev) => {
    ev.preventDefault();

    const $form = $(ev.currentTarget).closest('form');
    try {
      const res = await request.post('', {
        recipients: $form.find('[name="recipients"]').val(),
        content: $form.find('[name="content"]').val(),
      });
      if (res.success) {
        Notification.success(i18n('消息发送成功'));
        await delay(1000);
        window.location.reload();  
      }
    } catch (e) {
      Notification.error(e.message);
    }
  });
}));
