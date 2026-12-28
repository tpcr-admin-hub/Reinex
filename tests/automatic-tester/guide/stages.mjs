import { HOME } from './shoot.mjs';

/** The short tour of a first visit. */
async function closeTour({ page, settle }) {
  await page.locator('.tt-tour-popover').getByRole('button', { name: 'סגור' }).click();
  await settle();
}

/** The card of a client, from the list, on one of its tabs. */
async function openClient(who, name, tab) {
  await who.go('/students-list');
  await who.page.locator('main').getByRole('link', { name }).or(who.page.locator('main').getByRole('button', { name, exact: true })).first().click();
  await who.settle();
  if (tab) await clientTab(who, tab);
}
async function clientTab(who, tab) {
  await who.page.locator('main').getByRole('link', { name: tab, exact: true }).or(who.page.locator('main').getByRole('tab', { name: tab })).or(who.page.locator('main').getByRole('button', { name: tab, exact: true })).first().click();
  await who.settle();
}

/** Gil opens the farm's account. */
async function newFarm({ person }, farm) {
  await farm.createOwner();
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/login');
  await gil.picture('sign-in', { area: page.locator('form').first(), marks: [page.locator('input[type=email]'), page.locator('input[type=password]'), page.locator('button[type=submit]'), page.getByText('שכחת סיסמה?')], pad: 24 });
  await page.fill('input[type=email]', farm.OWNER);
  await page.fill('input[type=password]', farm.saved().password);
  await page.click('button[type=submit]');
  await page.waitForURL(/select-org|calendar/);
  await gil.settle();
  await gil.button('יצירת ארגון חדש').click();
  await gil.dialog().locator('input').first().fill(farm.FARM);
  await gil.button('יצירת הארגון').click();
  await page.waitForURL(/calendar/);
  await gil.settle();
  await closeTour(gil);
  await gil.keep();
}

/** Gil: services and their prices, a price that changes on a date. */
async function services({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/services');
  await gil.picture('services-list', { marks: [gil.button('הוספת שירות')], height: 330 });
  const list = [['רכיבה טיפולית', '45', '180', 0], ['רכיבה קבוצתית', '60', '120', 0], ['טיול רכיבה', '60', '250', 0]];
  for (const [name, minutes, price] of list) {
    await gil.button('הוספת שירות').click();
    await page.fill('#service-name', name);
    await page.fill('#service-duration', minutes);
    await gil.choose(page.locator('#service-payment-model'), 'תעריף אחד לשיעור');
    await page.fill('#service-default-customer-charge', price);
    if (name === 'רכיבה טיפולית') {
      await gil.picture('service-new', { area: gil.dialog(), marks: [page.locator('#service-name'), page.locator('#service-duration'), page.locator('#service-payment-model'), page.locator('#service-default-customer-charge'), gil.dialog().getByRole('button', { name: 'שמירה' })] });
    }
    await gil.dialog().getByRole('button', { name: 'שמירה' }).click();
    await gil.dialog().waitFor({ state: 'hidden' });
    await gil.settle();
  }
  await gil.button('עריכת השירות רכיבה טיפולית').click();
  await page.fill('#service-default-customer-charge', '195');
  await gil.settle();
  await page.locator('[role=dialog] input[type=date]').first().fill('2027-01-01');
  await gil.picture('service-price-change', { area: gil.dialog(), marks: [page.locator('#service-default-customer-charge'), page.locator('[role=dialog] input[type=date]'), gil.dialog().getByRole('button', { name: 'שמירה' })] });
  await gil.dialog().getByRole('button', { name: 'שמירה' }).click();
  await gil.dialog().waitFor({ state: 'hidden' });
}

/** Gil: when a lesson that did not happen is charged and paid, and the funds. */
async function moneyRules({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/Settings');
  await gil.picture('settings', { marks: [gil.button('פתיחת הגדרות חיוב')] });
  await gil.button('פתיחת הגדרות חיוב').click();
  await page.locator('#billing-policy-no_show').click();
  await page.locator('#billing-policy-cancelled_student').click();
  await page.fill('#billing-policies-effective-date', '2026-12-01');
  await gil.picture('billing-rules', { area: gil.dialog(), marks: [page.locator('#billing-policy-no_show'), page.locator('#billing-policy-cancelled_student'), page.locator('#billing-policies-effective-date'), gil.button('שמירת המדיניות')] });
  await gil.button('שמירת המדיניות').click();
  await gil.settle();
  const fund = async (provider, customer, claim, first) => {
    await page.fill('#hmo-provider-name', provider);
    if (first) {
      await gil.middle(gil.button('יצירת גורם מממן'));
      await gil.picture('fund-new', { area: gil.dialog(), marks: [page.locator('#hmo-provider-name'), gil.button('יצירת גורם מממן')] });
    }
    await gil.button('יצירת גורם מממן').click();
    await gil.settle();
    const lists = gil.dialog().locator('#hmo-track-name').locator('xpath=ancestor::form|ancestor::div[.//button[contains(.,"יצירת מסלול")]]').last().getByRole('combobox');
    await gil.choose(lists.nth(0), provider);
    await gil.choose(lists.nth(1), 'רכיבה טיפולית');
    await page.fill('#hmo-track-name', `${provider} רכיבה`);
    await gil.settle();
    await page.fill('#track-customer-charge', customer);
    await page.fill('#track-insurer-claim', claim);
    if (first) {
      await gil.middle(page.locator('#hmo-track-name'));
      await gil.picture('fund-track', { area: gil.dialog(), marks: [lists.nth(0), lists.nth(1), page.locator('#track-customer-charge'), page.locator('#track-insurer-claim'), gil.button('יצירת מסלול')] });
    }
    await gil.button('יצירת מסלול').click();
    await gil.settle();
  };
  await fund('כללית', '40', '150', true);
  await fund('מאוחדת', '35', '155', false);
}

/** Gil: a health form with a red flag, required for the riding lessons, and the waiting list form. */
async function forms({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  const create = async (name, kind, picture) => {
    await gil.go('/forms');
    await gil.button('יצירת טופס חדש').click();
    await gil.choose(page.locator('#form-usage'), kind);
    await page.fill('#form-name', name);
    if (picture) await gil.picture(picture, { area: gil.dialog(), marks: [page.locator('#form-name'), page.locator('#form-usage'), gil.button('יצירת הטופס')] });
    await gil.button('יצירת הטופס').click();
    await page.waitForURL(/forms\/[0-9a-f-]{36}/);
    await gil.settle();
  };
  const question = async (kind, title, { flag = false, required = false } = {}) => {
    await gil.button(kind).click();
    if (title) await page.getByLabel('כותרת שאלה', { exact: true }).fill(title);
    if (required) await page.getByRole('switch', { name: 'שדה חובה' }).click();
    if (flag) await page.getByRole('checkbox', { name: 'דגל אדום לתשובה "כן"' }).click();
    await gil.settle();
  };
  await create('הצהרת בריאות', 'טופס חובה', 'form-new');
  await page.getByLabel('שם הסעיף').fill('פרטי בריאות');
  await question('שאלת כן / לא', 'האם יש רגישות או מחלה?', { required: true, flag: true });
  await page.setViewportSize({ width: 1280, height: 1330 });
  await gil.middle(page.getByRole('heading', { name: 'בונה הטפסים' }));
  await gil.picture('form-builder', { marks: [gil.button('שאלת כן / לא'), page.getByLabel('כותרת שאלה', { exact: true }), page.getByRole('switch', { name: 'שדה חובה' }), page.getByRole('checkbox', { name: 'דגל אדום לתשובה "כן"' }), gil.button('תצוגה מלאה'), gil.button('פרסום')] });
  await page.setViewportSize({ width: 1280, height: 800 });
  await question('טקסט ארוך', 'אם כן, נא לפרט');
  await question('שאלת אישור', 'הפרטים שמסרתי נכונים', { required: true });
  await question('חתימה', '', { required: true });
  await gil.button('פרסום').click();
  await gil.settle();
  await create('הרשמה לרשימת המתנה', 'טופס רשימת המתנה');
  await gil.button('פרסום').click();
  await gil.settle();
}

/** Gil: the health form is required for the riding lessons. */
async function requiredForm({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/services');
  await gil.button('עריכת השירות רכיבה טיפולית').click();
  await gil.button('הוספת טופס חובה').click();
  await gil.settle();
  await page.fill('#new-rf-label', 'הצהרת בריאות');
  await gil.choose(page.locator('#new-rf-form'), 'הצהרת בריאות');
  const add = gil.dialog().getByRole('button', { name: 'הוספה', exact: true });
  await gil.middle(page.locator('#new-rf-enforcement'));
  await gil.picture('service-form', { area: gil.dialog(), marks: [page.locator('#new-rf-label'), page.locator('#new-rf-form'), page.locator('#new-rf-enforcement'), add] });
  await add.click();
  await gil.dialog().getByRole('button', { name: 'שמירה' }).click();
  await gil.settle();
}

/** Gil: the report an instructor writes after a lesson. The feature itself is turned on by the system's owner. */
async function lessonReport({ person }, farm) {
  const { permissions } = (await farm.ok(farm.db.from('organizations').select('permissions').eq('name', farm.FARM)))[0];
  await farm.ok(farm.db.from('organizations').update({ permissions: { ...permissions, session_reports_enabled: true } }).eq('name', farm.FARM));
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/services');
  await gil.button('עריכת השירות רכיבה טיפולית').click();
  await gil.settle();
  const ready = gil.button('יצירת טופס דיווח ברירת מחדל');
  await gil.middle(ready);
  await gil.picture('service-report', { area: gil.dialog(), marks: [ready, gil.dialog().getByRole('button', { name: 'שמירה' })] });
  await ready.click();
  await gil.settle();
  const list = gil.dialog().getByRole('combobox').filter({ hasText: 'ללא טופס דיווח' });
  if (await list.count()) {
    await list.click();
    await page.getByRole('option').last().click();
  }
  await gil.dialog().getByRole('button', { name: 'שמירה' }).click();
  await gil.settle();
}

/** Gil: the people who work on the farm, their hours and their pay. */
async function team({ person }, farm) {
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/employees');
  const people = [
    { number: '101', first: 'שירה', last: 'מזרחי', email: farm.INSTRUCTOR, phone: '050-1110003' },
    { number: '102', first: 'עומר', last: 'דיין', phone: '050-1110004' },
    { number: '103', first: 'רחל', last: 'אדלר', email: farm.OFFICE, phone: '050-1110002', office: true },
  ];
  for (const one of people) {
    await gil.button('עובד חדש').click();
    if (one.office) {
      await gil.choose(gil.dialog().getByRole('combobox').first(), 'משרד');
      await gil.dialog().getByRole('button', { name: 'לא', exact: true }).click();
    }
    await page.fill('#employeeId', one.number);
    await page.fill('#firstName', one.first);
    await page.fill('#lastName', one.last);
    if (one.email) await page.fill('#email', one.email);
    await page.fill('#phone', one.phone);
    await page.fill('#startDate', '2026-12-01');
    if (one.number === '101') await gil.picture('employee-new', { area: gil.dialog(), marks: [gil.dialog().getByRole('combobox'), page.locator('#employeeId'), page.locator('#email'), page.locator('#startDate'), gil.button('הבא')] });
    await gil.button('הבא').click();
    if (one.email) {
      await gil.button(/שליחת הזמנה למשתמש/).click();
      await gil.settle();
      if (one.number === '101') await gil.picture('employee-invite', { area: gil.dialog(), marks: [gil.button('שליחת ההזמנה')] });
      await gil.button('שליחת ההזמנה').click();
    } else await gil.button(/המשך ללא הזמנה/).click();
    await gil.settle();
    await page.keyboard.press('Escape');
    await gil.settle();
  }
}

/** Gil: which services each instructor gives, and when. */
async function hours({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  const all = { 'שירה מזרחי': [['רכיבה טיפולית', 1, [0, 1, 2, 3, 4]], ['טיול רכיבה', 1, [0, 1, 2, 3, 4, 5]]], 'עומר דיין': [['רכיבה טיפולית', 1, [0, 1, 2, 3, 4]], ['רכיבה קבוצתית', 4, [0, 2, 4]]] };
  const DAYS = ['יום ראשון', 'יום שני', 'יום שלישי', 'יום רביעי', 'יום חמישי', 'יום שישי'];
  for (const [name, services] of Object.entries(all)) {
    await gil.go('/employees');
    await gil.button(name).click();
    await gil.settle();
    if (name === 'שירה מזרחי') await gil.picture('employee-card', { marks: [gil.button('שירה מזרחי'), gil.button('השלמת שירותים')] });
    await gil.button('השלמת שירותים').click();
    const add = gil.dialog().getByRole('button', { name: 'הוספת שירות' });
    for (const [index, [service, places, days]] of services.entries()) {
      await add.click();
      await gil.choose(gil.dialog().getByRole('combobox').filter({ hasText: 'בחירת שירות' }), service);
      await gil.dialog().locator('input[type=number]').nth(index).fill(String(places));
      for (const [row, day] of days.entries()) {
        await gil.dialog().getByRole('button', { name: 'הוספת שעות עבודה' }).nth(index).click();
        await gil.choose(page.locator(`#capability-${index}-day-${row}`), DAYS[day]);
        await page.fill(`#capability-${index}-start-${row}`, '08:00');
        await page.fill(`#capability-${index}-end-${row}`, '19:00');
        if (name === 'שירה מזרחי' && index === 0 && row === 0) {
          await gil.picture('employee-hours', { area: gil.dialog(), marks: [gil.dialog().getByRole('combobox'), gil.dialog().locator('input[type=number]'), page.locator('#capability-0-day-0'), page.locator('#capability-0-start-0'), gil.dialog().getByRole('button', { name: 'הוספת שעות עבודה' }), gil.dialog().getByRole('button', { name: 'שמירת השינויים' })] });
        }
      }
    }
    await gil.dialog().getByRole('button', { name: 'שמירת השינויים' }).click();
    await gil.dialog().waitFor({ state: 'hidden' });
    await gil.settle();
  }
}

/** Gil: what each person earns, and a raise from a date. */
async function pay({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  const card = async (name) => {
    await gil.go('/employees');
    await gil.button(name).click();
    await gil.settle();
    await page.getByRole('tab', { name: 'פיננסים' }).click();
    await gil.settle();
  };
  const saved = async () => {
    await gil.button('שמירת תעריף').click();
    await page.getByRole('button', { name: 'שמירת תעריף' }).waitFor({ state: 'hidden' });
    await gil.settle();
  };
  const rate = async (amount, unit, from, picture) => {
    await page.locator('input[id^=rate-amount]').fill(amount);
    await page.getByRole('radio', { name: unit }).click();
    await page.locator('input[id^=rate-date]').fill(from);
    await gil.middle(gil.button('שמירת תעריף'));
    if (picture) await gil.picture(picture, { area: page.locator('input[id^=rate-amount]').locator('xpath=ancestor::section[1]|ancestor::div[contains(@class,"rounded")][last()]').last(), marks: [page.locator('input[id^=rate-amount]'), page.getByRole('radio', { name: unit }), page.locator('input[id^=rate-date]'), gil.button('שמירת תעריף')] });
    await saved();
  };
  await card('שירה מזרחי');
  await gil.button('הגדרת תעריף').click();
  await rate('120', 'לשעה', '2026-12-01', 'pay-rate');
  await gil.button('הגדרת תעריף').click();
  await rate('150', 'למפגש', '2026-12-01');
  await gil.button('עדכון תעריף').click();
  await rate('140', 'לשעה', '2026-12-16');
  await card('עומר דיין');
  for (let index = 0; index < 2; index += 1) {
    await gil.button('הגדרת תעריף').click();
    await rate('100', 'לשעה', '2026-12-01');
  }
  await card('רחל אדלר');
  await gil.button('הוספת תעריף').click();
  await gil.dialog().getByRole('button', { name: /שעתי/ }).click();
  await page.locator('input[id^=rate-amount]').fill('45');
  await page.locator('input[id^=rate-date]').fill('2026-12-01');
  await gil.picture('pay-hourly', { area: gil.dialog(), marks: [gil.dialog().getByRole('button', { name: /שעתי/ }), page.locator('input[id^=rate-amount]'), page.locator('input[id^=rate-date]'), gil.button('שמירת תעריף')] });
  await saved();
}

/** Rachel and Shira join through the message they got. */
async function join({ person }, farm) {
  const { password } = farm.saved();
  for (const [name, email, first, last, number, phone] of [['rachel', farm.OFFICE, 'רחל', 'אדלר', '050-1110002', false], ['shira', farm.INSTRUCTOR, 'שירה', 'מזרחי', '050-1110003', true]]) {
    const who = await person(name, { phone });
    const { page } = who;
    const link = await farm.mailedLink(email, /complete-registration/);
    const invitation = link.match(/invitation_token=([^&]+)/)[1];
    await page.goto(link);
    await who.settle();
    if (phone) await who.picture('join-password', { marks: [page.locator('#invite-password'), page.locator('#invite-password-confirm'), page.locator('button[type=submit]')] });
    await page.fill('#invite-password', password);
    await page.fill('#invite-password-confirm', password);
    await page.click('button[type=submit]');
    await page.waitForURL(/account\/setup|accept-invite/);
    await who.settle();
    if (phone) await who.picture('join-details');
    await farm.completeProfile(email, first, last, number);
    await page.goto(`${HOME}/#/accept-invite?invitation_token=${invitation}`);
    await page.reload();
    await who.settle();
    if (phone) await who.picture('join-accept', { marks: [who.button('אישור הצטרפות')] });
    await who.button('אישור הצטרפות').click();
    await who.button('מעבר ליומן').click();
    await page.waitForURL(/calendar/);
    await who.settle();
    await closeTour(who);
    await who.keep();
  }
  await rolePicture(await person('gil'));
}

/** Gil: where an employee's role is changed; nothing is saved. */
export async function rolePicture(gil) {
  await gil.go('/employees');
  await gil.button('רחל אדלר').click();
  await gil.settle();
  await gil.button('שינוי הרשאה').click();
  const manager = gil.dialog().getByRole('button', { name: /^ניהול/ });
  await manager.click();
  await gil.picture('employee-role', { area: gil.dialog(), marks: [manager, gil.dialog().getByRole('group', { name: 'מעביר/ה שיעורים' }), gil.button('שמירת ההרשאה')] });
  await gil.dialog().getByRole('button', { name: 'ביטול', exact: true }).click();
}

/** Rachel: a new client, what is important to know, a special price. */
async function clients({ person }, farm) {
  await farm.addFamilies();
  const rachel = await person('rachel');
  const { page } = rachel;
  await rachel.go('/students-list');
  await rachel.picture('clients-list', { marks: [rachel.button('הוספת'), page.getByPlaceholder(/חיפוש/)] });
  await rachel.button('הוספת').click();
  await page.fill('#student-first-name', 'אלה');
  await page.fill('#student-last-name', 'שחר');
  await page.fill('#date-of-birth', '2016-04-10');
  await page.fill('#safety-note', 'אלרגיה לדבורים, מזרק בתיק האדום');
  await rachel.middle(page.locator('#guardian-phone'));
  await rachel.picture('client-new', { area: rachel.dialog(), marks: [page.locator('#identity-number'), page.locator('#date-of-birth'), page.locator('#guardian-phone')] });
  await rachel.go('/account');
  await rachel.go('/students-list');
  await rachel.button('עריכת נועה ברק').click();
  await rachel.settle();
  await page.fill('#safety-note', 'אלרגיה לאבק, משאף בתיק');
  await rachel.middle(page.locator('#safety-note'));
  await rachel.picture('client-safety', { area: rachel.dialog(), marks: [page.locator('#safety-note'), rachel.button('שמירת שינויים')] });
  await rachel.button('שמירת שינויים').click();
  await rachel.settle();
  await rachel.button('עריכת תמר פרידמן').click();
  await rachel.settle();
  await page.fill('#special-rate', '100');
  await rachel.settle();
  await page.locator('#special-rate').locator('xpath=following::input[@type="date"][1]').fill('2026-12-01');
  await rachel.middle(page.locator('#special-rate'));
  await rachel.picture('client-price', { area: rachel.dialog(), marks: [page.locator('#special-rate'), page.locator('#special-rate').locator('xpath=following::input[@type="date"][1]')] });
  await rachel.button('שמירת שינויים').click();
  await rachel.settle();
}

/** Rachel: the approval of a fund. */
async function approvals({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  for (const [name, fund, number, lessons, from, until] of [['איתי לוי', 'כללית', '55120', '3', '2026-12-01', '2027-02-28'], ['מאיה כהן', 'מאוחדת', '7781', '12', '2026-11-01', '2027-01-31']]) {
    await openClient(rachel, name);
    if (name === 'איתי לוי') await rachel.picture('client-card', { marks: [rachel.button('שליחת טופס'), page.locator('main').getByText('כספים', { exact: true })] });
    await clientTab(rachel, 'כספים');
    await rachel.button('הוספת אישור').click();
    await rachel.choose(page.locator('#authorization-track'), new RegExp(fund));
    await page.fill('#authorization-reference', number);
    await page.fill('#authorized-lessons', lessons);
    await page.fill('#valid-from', from);
    await page.fill('#expires-at', until);
    if (name === 'איתי לוי') await rachel.picture('approval-new', { area: rachel.dialog(), marks: [page.locator('#authorization-track'), page.locator('#authorization-reference'), page.locator('#authorized-lessons'), page.locator('#expires-at'), rachel.button('יצירת האישור')] });
    await rachel.button('יצירת האישור').click();
    await rachel.settle();
  }
}

/** Rachel sends the health form to Dana, and Dana fills it on her phone. */
async function parentForm({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  await openClient(rachel, 'נועה ברק');
  await rachel.button('שליחת טופס').click();
  await rachel.choose(page.locator('#send-form-template'), 'הצהרת בריאות');
  await rachel.picture('form-send', { area: rachel.dialog(), marks: [page.locator('#send-form-template'), page.locator('#send-form-method'), page.locator('#send-form-validity'), rachel.dialog().getByRole('button', { name: 'שליחת הטופס' })] });
  await rachel.dialog().getByRole('button', { name: 'שליחת הטופס' }).click();
  await rachel.settle();
  const message = page.getByRole('link', { name: 'פתיחת הודעת וואטסאפ' });
  await rachel.picture('form-sent', { area: rachel.dialog(), marks: [message] });
  const [chat] = await Promise.all([page.waitForEvent('popup'), message.click()]);
  const text = new URL(chat.url()).searchParams.get('text');
  await chat.close();
  const dana = await person('dana', { phone: true });
  const phone = dana.page;
  await phone.goto(text.match(/https?:\/\/\S+/)[0]);
  await dana.settle();
  await dana.button('הבנתי').click();
  await phone.getByRole('radio', { name: 'כן' }).first().click();
  await phone.getByLabel('אם כן, נא לפרט').fill('אלרגיה לאבק, יש לנועה משאף');
  await dana.picture('parent-form', { marks: [phone.getByRole('radio', { name: 'כן' }), phone.getByLabel('אם כן, נא לפרט')] });
  await phone.getByRole('checkbox').first().click();
  const paper = phone.locator('canvas').first();
  await dana.middle(paper);
  const box = await paper.boundingBox();
  await phone.mouse.move(box.x + 40, box.y + 60);
  await phone.mouse.down();
  for (let step = 1; step <= 24; step += 1) await phone.mouse.move(box.x + 40 + step * 7, box.y + 60 + Math.sin(step / 1.6) * 22);
  await phone.mouse.up();
  await dana.picture('parent-sign', { marks: [paper, dana.button('שליחת הטופס')] });
  await dana.button('שליחת הטופס').click();
  await dana.settle();
  await dana.picture('parent-sent', { height: 420 });
  await rachel.go('/account');
  await openClient(rachel, 'נועה ברק', 'טפסים');
  await rachel.picture('form-answers', { height: 620 });
}

/** Rachel: the weekly lessons, and the lessons of the month out of them. */
async function schedule({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  const lessons = [
    [['נועה ברק'], 'שירה מזרחי', 'רכיבה טיפולית', 'שלישי', '16:00'],
    [['איתי לוי'], 'שירה מזרחי', 'רכיבה טיפולית', 'רביעי', '15:00'],
    [['מאיה כהן'], 'עומר דיין', 'רכיבה טיפולית', 'חמישי', '14:00'],
    [['יואב פרידמן', 'תמר פרידמן'], 'עומר דיין', 'רכיבה קבוצתית', 'ראשון', '17:00'],
  ];
  await rachel.go('/calendar/templates');
  for (const [index, [names, instructor, service, day, hour]] of lessons.entries()) {
    await rachel.button('שיעור קבוע חדש').click();
    for (const name of names) {
      await rachel.button('הוספת תלמיד/ה').click();
      await rachel.dialog().getByRole('button', { name: new RegExp(name) }).click();
    }
    await rachel.choose(page.locator('#template-instructor'), instructor);
    await rachel.settle();
    await rachel.choose(page.locator('#template-service'), service);
    await rachel.choose(page.locator('#template-day'), day);
    await page.fill('#template-valid-from', '2026-12-01');
    await rachel.settle();
    await rachel.choose(page.locator('#template-time'), hour);
    if (!index) await rachel.picture('template-new', { area: rachel.dialog(), marks: [rachel.button('הוספת תלמיד/ה'), page.locator('#template-instructor'), page.locator('#template-day'), page.locator('#template-valid-from'), rachel.button('יצירת שיעור קבוע')] });
    await rachel.button('יצירת שיעור קבוע').click();
    await rachel.settle();
    const anyway = rachel.button('יצירת השיעור הקבוע בכל זאת');
    if (await anyway.count()) await anyway.click();
    await rachel.settle();
  }
  await rachel.button('שבוע').click();
  await rachel.picture('templates-week');
  await rachel.go('/calendar');
  await rachel.button('מילוי היומן').click();
  for (const [from, until, picture] of [['2026-12-01', '2026-12-31', true], ['2027-01-01', '2027-01-31', false]]) {
    if (!picture) await rachel.button('מילוי היומן').click();
    await rachel.button('בחירת תאריכים').click();
    await page.fill('#generation-start-date', from);
    await page.fill('#generation-end-date', until);
    await rachel.button('תצוגה מקדימה').click();
    await rachel.settle();
    await rachel.dialog().getByText(/מועדים:/).first().waitFor();
    if (picture) await rachel.picture('generate', { area: rachel.dialog(), marks: [rachel.button('בחירת תאריכים'), page.locator('#generation-start-date'), page.locator('#generation-end-date'), rachel.button('ביצוע היצירה')] });
    await rachel.button('ביצוע היצירה').click();
    await rachel.settle();
    await page.keyboard.press('Escape');
    await rachel.settle();
  }
}

/** The window of a lesson, from the calendar of its day. In the example farm a day has one lesson. */
async function openLesson(who, date, name) {
  await who.go('/account');
  await who.go(`/calendar?date=${date}`);
  await who.page.locator('.reinex-calendar-event').first().click();
  await who.dialog().locator('[data-participant-row]').filter({ hasText: name }).waitFor();
  await who.settle();
}
const rowOf = (who, name) => who.dialog().locator('[data-participant-row]').filter({ hasText: name });
async function confirmMark(who) {
  await who.dialog().getByRole('group', { name: 'אישור שינוי סטטוס' }).getByRole('button', { name: /אישור/ }).click();
  await who.settle();
}
async function came(who, date, name) {
  await openLesson(who, date, name);
  const mark = rowOf(who, name).locator('[data-mark-attended]');
  if (!await mark.count()) return; // the stage ran before
  await mark.click();
  await confirmMark(who);
}
async function absent(who, date, name, what, { free = false, picture } = {}) {
  await openLesson(who, date, name);
  const row = rowOf(who, name);
  await row.getByRole('button', { name: 'היעדרות או ביטול' }).click();
  await who.dialog().getByRole('radio', { name: what }).click();
  if (free) {
    await who.dialog().getByRole('checkbox').click();
    await who.dialog().getByRole('radio', { name: /ללא שכר על המפגש/ }).click();
  }
  if (picture) await who.picture(picture, { area: who.dialog(), marks: [row.getByRole('button', { name: 'היעדרות או ביטול' }), who.dialog().getByRole('radio', { name: what }), ...(free ? [who.dialog().getByRole('checkbox'), who.dialog().getByRole('radio', { name: /ללא שכר על המפגש/ })] : []), who.dialog().getByRole('button', { name: 'המשך' })] });
  await who.dialog().getByRole('button', { name: 'המשך' }).click();
  await confirmMark(who);
}

/** Shira on her phone: her day, attendance, a report, the phone of a parent. */
async function instructorDay({ person }) {
  const shira = await person('shira', { phone: true });
  const { page } = shira;
  await shira.go('/calendar?date=2026-12-01');
  await shira.picture('phone-calendar', { marks: [page.getByRole('button', { name: /1 בדצמבר/ }), page.locator('.reinex-calendar-event')] });
  await openLesson(shira, '2026-12-01', 'נועה');
  const row = rowOf(shira, 'נועה');
  await shira.picture('phone-lesson', { marks: [row.locator('[data-safety-note]'), row.locator('[data-mark-attended]'), row.getByRole('button', { name: 'סימון היעדרות' }), row.getByRole('button', { name: 'תיעוד דיווח מפגש' }), row.getByRole('button', { name: 'פעולות נוספות' })], below: true });
  await row.locator('[data-mark-attended]').click();
  await shira.picture('phone-confirm', { marks: [shira.dialog().getByRole('group', { name: 'אישור שינוי סטטוס' }).getByRole('button', { name: /אישור/ })] });
  await confirmMark(shira);
  await row.getByRole('button', { name: 'פעולות נוספות' }).click();
  await shira.picture('phone-more', { marks: [/החזרה למתוכנן/, /התקשרות/, /פתיחת כרטיס/].map((name) => page.getByRole('menuitem', { name })) });
  await page.keyboard.press('Escape');
  await came(shira, '2026-12-08', 'נועה');
  await came(shira, '2026-12-02', 'איתי');
  await came(shira, '2026-12-09', 'איתי');
  await shira.go('/pending-reports');
  await shira.picture('phone-pending', { marks: [shira.button('דיווח מפגש')] });
  await shira.button('דיווח מפגש').click();
  await shira.settle();
  await shira.picture('phone-report');
}

/** Rachel: the rest of the month, and the absences. */
async function officeMonth({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  await rachel.go('/calendar?date=2026-12-10');
  await rachel.button('שבוע').click();
  await rachel.picture('calendar-week', { marks: [rachel.button('שיעור חדש'), rachel.button('לתאריך קודם'), rachel.button(/דורש תשומת לב/)] });
  await absent(rachel, '2026-12-10', 'מאיה', /ביטול ע"י הלקוח/, { picture: 'absence' });
  for (const date of ['2026-12-03', '2026-12-17', '2026-12-24']) await came(rachel, date, 'מאיה');
  for (const date of ['2026-12-16', '2026-12-23']) await came(rachel, date, 'איתי');
  await absent(rachel, '2026-12-15', 'נועה', /לא הגיע/);
  await absent(rachel, '2026-12-22', 'נועה', /ביטול ע"י הלקוח/, { free: true, picture: 'absence-free' });
}

/** Rachel: the group, where one came and one did not, and a lesson that the farm cancelled. */
async function group({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  for (const name of ['יואב', 'תמר']) await came(rachel, '2026-12-06', name);
  await came(rachel, '2026-12-20', 'יואב');
  await absent(rachel, '2026-12-20', 'תמר', /לא הגיע/);
  await openLesson(rachel, '2026-12-13', 'תמר');
  await rachel.dialog().getByRole('button', { name: 'פעולות נוספות' }).last().click();
  await page.getByRole('menuitem', { name: /ביטול השיעור/ }).click();
  await rachel.settle();
  await rachel.picture('lesson-cancel', { area: rachel.dialog(), marks: [rachel.dialog().getByRole('button', { name: 'ביטול השיעור' })] });
  await rachel.dialog().getByRole('button', { name: 'ביטול השיעור' }).click();
  await rachel.settle();
}

/** Rachel: a one-time client and a trip at a price that was agreed with them. */
async function oneTime({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  await rachel.go('/one-time-customers');
  await rachel.button('הוספת לקוח/ה').click();
  await page.fill('#client-first-name', 'רוני');
  await page.fill('#client-last-name', 'אביטל');
  await page.fill('#client-phone', '052-1234505');
  await rachel.picture('one-time-new', { area: rachel.dialog(), marks: [page.locator('#client-first-name'), page.locator('#client-phone')] });
  await rachel.dialog().locator('button[type=submit]').or(rachel.dialog().getByRole('button', { name: /^(שמירה|יצירה|הוספה)/ })).first().click();
  await page.waitForURL(/one-time-customers\/.+/);
  await rachel.go('/calendar?date=2026-12-18');
  await rachel.button('שיעור חדש').click();
  await rachel.settle();
  await page.locator('#primary-student').click();
  await page.locator('#primary-student').fill('רוני');
  await page.getByRole('option', { name: /רוני/ }).first().click();
  await rachel.choose(page.locator('#service'), 'טיול רכיבה');
  await page.fill('#date', '2026-12-18');
  await rachel.settle();
  await rachel.choose(page.locator('#instructor'), 'שירה מזרחי');
  await rachel.settle();
  await rachel.choose(page.locator('#time'), '10:00');
  await page.fill('#direct-client-charge-amount', '220');
  await rachel.middle(page.locator('#date'));
  await rachel.picture('lesson-new', { area: rachel.dialog(), marks: [page.locator('#primary-student'), page.locator('#service'), page.locator('#date'), page.locator('#instructor'), page.locator('#time'), page.locator('#direct-client-charge-amount'), rachel.button('יצירת שיעור')] });
  await rachel.button('יצירת שיעור').click();
  await rachel.settle();
  await came(rachel, '2026-12-18', 'רוני');
}

/** Rachel: payments, a payment that was written twice, the balances. */
async function payments({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  const paid = async (name, amount, date, note, picture) => {
    await openClient(rachel, name, 'כספים');
    await rachel.button('רישום תשלום').click();
    await page.fill('#manual-entry-amount', amount);
    await page.fill('#manual-entry-date', date);
    await page.fill('#manual-entry-notes', note);
    if (picture) await rachel.picture('payment', { area: rachel.dialog(), marks: [page.locator('#manual-entry-amount'), page.locator('#manual-entry-date'), page.locator('#manual-entry-notes'), rachel.button('שמירת התנועה')] });
    await rachel.button('שמירת התנועה').click();
    await rachel.settle();
    if (picture) await rachel.picture('payment-confirm', { area: rachel.dialog(), marks: [rachel.button('שמירת התשלום')] });
    await rachel.button('שמירת התשלום').click();
    await rachel.settle();
  };
  await paid('נועה ברק', '360', '2026-12-08', 'ביט, דנה', true);
  await paid('נועה ברק', '360', '2026-12-08', 'ביט, דנה');
  const second = page.getByTestId('wallet-line').filter({ hasText: 'ביט, דנה' }).first();
  await rachel.picture('wallet', { marks: [rachel.button('רישום תשלום'), second.getByRole('button', { name: 'פעולות' })] });
  await second.getByRole('button', { name: 'פעולות' }).click();
  await page.getByRole('menuitem', { name: 'ביטול התשלום' }).click();
  await rachel.settle();
  await rachel.picture('payment-undo', { area: rachel.dialog(), marks: [rachel.button('ביטול התשלום')] });
  await rachel.dialog().getByRole('button', { name: 'ביטול התשלום' }).click();
  await rachel.settle();
  await paid('איתי לוי', '120', '2026-12-09', 'מזומן, אורי');
  await rachel.go('/financials');
  await page.getByRole('tab', { name: 'חיובי לקוחות' }).click();
  await rachel.picture('balances', { marks: [page.getByRole('tab', { name: 'חיובי לקוחות' })] });
}

/** Rachel: the month of a fund, from the file to the money. */
async function funds({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  await rachel.go('/financials');
  await page.getByRole('tab', { name: 'גורמים מממנים' }).click();
  await rachel.settle();
  await rachel.button(/כללית/).click();
  await rachel.settle();
  await rachel.picture('fund-month', { marks: [rachel.button(/כללית/), rachel.button('ייצוא לאקסל'), page.getByTestId('hmo-next-step').getByRole('button').last()] });
  await page.getByTestId('hmo-next-step').getByRole('button').last().click();
  await rachel.settle();
  await page.getByTestId('hmo-record-payment').click();
  await page.fill('#hmo-payment-amount', '450');
  await rachel.picture('fund-payment', { area: rachel.dialog(), marks: [page.locator('#hmo-payment-amount'), page.locator('#hmo-payment-date'), page.locator('#hmo-payment-reference'), rachel.dialog().getByRole('button', { name: /שמירה/ })] });
  await rachel.dialog().getByRole('button', { name: /שמירה/ }).click();
  await rachel.settle();
}

/** Gil: the pay of the month and the file for the accountant. */
async function payroll({ person }) {
  const gil = await person('gil');
  const { page } = gil;
  await gil.go('/financials');
  await gil.settle();
  await gil.picture('payroll', { marks: [page.getByRole('tab', { name: 'שכר' }), page.locator('[data-payroll-excel]')] });
  await gil.go('/employees');
  await gil.button('שירה מזרחי').click();
  await gil.settle();
  await page.getByRole('tab', { name: 'פיננסים' }).click();
  await gil.settle();
  await gil.middle(gil.button('סיכום עם פירוט'));
  await gil.picture('employee-pay', { marks: [gil.button('סיכום עם פירוט'), page.locator('#finance-amount')] });
}

/** Rachel: a client who comes when there is a free hour, and the calendar that offers them. */
async function freeHours({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  await rachel.go('/waiting-list');
  await rachel.button('רשומה חדשה').click();
  await page.locator('#waiting-student').click();
  await page.locator('#waiting-student').fill('רוני');
  await page.getByRole('option', { name: /רוני/ }).first().click();
  await rachel.choose(page.locator('#waiting-service'), 'טיול רכיבה');
  await rachel.button('יום שלישי').click();
  await rachel.button('ללא שעות').click();
  await page.locator('#waiting-regular').click();
  await page.locator('#waiting-one-off').click();
  await rachel.middle(page.locator('#waiting-regular'));
  await rachel.picture('waiting-new', { area: rachel.dialog(), marks: [page.locator('#waiting-service'), rachel.button('יום שלישי'), page.locator('#waiting-regular'), page.locator('#waiting-one-off')] });
  await rachel.dialog().getByRole('button', { name: 'שמירה' }).click();
  await rachel.settle();
  await rachel.go('/calendar?date=2027-01-05');
  await rachel.settle();
  const offers = page.locator('[data-one-off-offers]').first();
  await offers.waitFor();
  await rachel.picture('offers-calendar', { marks: [offers] });
  await offers.click();
  await rachel.settle();
  await rachel.picture('offers', {});
}

/** Rachel: a break of a few weeks, and leaving from a date. */
async function breaks({ person }) {
  const rachel = await person('rachel');
  const { page } = rachel;
  await openClient(rachel, 'מאיה כהן');
  const menu = page.locator('main button:has(.sr-only:text-is("פעולות נוספות"))').first();
  await menu.waitFor();
  await menu.click();
  await page.waitForTimeout(300);
  await rachel.picture('client-menu', { marks: [menu, page.getByRole('menuitem', { name: /השהי|הפסקה/ }), page.getByRole('menuitem', { name: 'עזיבה' })], height: 520 });
  await page.getByRole('menuitem', { name: /השהי|הפסקה/ }).click();
  await page.fill('#suspend-from', '2027-01-03');
  await page.fill('#suspend-return', '2027-01-17');
  await rachel.settle();
  await rachel.picture('client-break', { area: rachel.dialog(), marks: [page.locator('#suspend-from'), page.locator('#suspend-return')] });
  await rachel.dialog().getByRole('button', { name: 'ביטול' }).click();
  await rachel.settle();
  await menu.click();
  await page.getByRole('menuitem', { name: 'עזיבה' }).click();
  await page.fill('#leave-from', '2027-01-10');
  await rachel.settle();
  await rachel.picture('client-leave', { area: rachel.dialog(), marks: [page.locator('#leave-from'), rachel.button('רישום העזיבה')] });
}

export const STAGES = [newFarm, services, moneyRules, forms, requiredForm, lessonReport, team, hours, pay, join, clients, approvals, parentForm, schedule, instructorDay, officeMonth, group, oneTime, payments, funds, payroll, freeHours, breaks];
