import { AccountCard } from '../account/AccountCard';
import { MyDataCard } from '../account/MyDataCard';
import { ProfileEditCard } from '../account/ProfileEditCard';
import { DeleteAccountCard } from '../account/DeleteAccountCard';
import { PlaceholderPage } from '../components/PlaceholderPage';
import { FeedbackSoundsToggle } from '../components/FeedbackSoundsToggle';
import { ThemeSwitcher } from '../components/ThemeSwitcher';
import { t } from '../i18n';
import { GoalPicker } from '../progress/GoalPicker';
import { ProgressSummary } from '../progress/ProgressSummary';
import { WeekCalendar } from '../progress/WeekCalendar';
import { SyncIndicator } from '../sync/SyncIndicator';

export default function ProfilePage() {
  return (
    <PlaceholderPage title={t('profile.title')} description={t('profile.description')}>
      <ProgressSummary variant="full" />
      <AccountCard />
      <ProfileEditCard />
      <SyncIndicator />
      <WeekCalendar />
      <GoalPicker />
      <FeedbackSoundsToggle />
      <ThemeSwitcher />
      <MyDataCard />
      <DeleteAccountCard />
    </PlaceholderPage>
  );
}
