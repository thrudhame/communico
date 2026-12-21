import buoy from '../../assets/buoy-patch.webp';
import lighthouse from '../../assets/lighthouse-patch.png';

export function SetupMark(props: { role: 'home' | 'facade' }) {
  return (
    <img
      class='setup-mark'
      src={props.role === 'home' ? lighthouse : buoy}
      alt=''
    />
  );
}
