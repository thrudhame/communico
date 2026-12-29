import buoy from '../../assets/buoy-patch.webp';
import lighthouse from '../../assets/lighthouse-patch.png';

export function SetupMark(props: { role: 'home' | 'facade' | 'restore' }) {
  return (
    <img
      class='setup-mark'
      src={props.role === 'facade' ? buoy : lighthouse}
      alt=''
    />
  );
}
