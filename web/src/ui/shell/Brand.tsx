import lighthouse from '../../assets/lighthouse-patch.png';

export function Brand() {
  return (
    <div class='brand'>
      <img src={lighthouse} alt='' width='256' height='256' />
      <span>communico</span>
    </div>
  );
}
